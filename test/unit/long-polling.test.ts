import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { longPolling } from "../../src/long-polling.ts";
import { msgpackCodec } from "../../src/msgpack.ts";
import { FakeSocket } from "./fake-socket.ts";
import { pendingTimers, testClient, useMockedTime } from "./timers.ts";

useMockedTime();

const POLL_ID = "X-Anycable-Poll-ID";
const welcome = { type: "welcome", sid: "abc--proof+/=" };
const expired = { type: "disconnect", reason: "token_expired", reconnect: false };

function server() {
  const requests: {
    url: URL;
    headers: Headers;
    method?: string;
    credentials?: RequestCredentials;
    signal: AbortSignal;
    body: string;
    commands(): unknown[];
    respond(frames: object[], headers?: Record<string, string>, status?: number): void;
    reject(error: Error): void;
  }[] = [];
  const fetch: typeof globalThis.fetch = (url, init = {}) => new Promise((resolve, reject) => {
    const signal = init.signal!;
    signal.addEventListener("abort", () => reject(signal.reason));
    requests.push({
      url: new URL(String(url)),
      headers: new Headers(init.headers),
      method: init.method,
      credentials: init.credentials,
      signal,
      body: String(init.body),
      commands() { return this.body.split("\n").map((line) => JSON.parse(line)); },
      respond(frames, headers, status = 200) {
        const body = frames.map((frame) => JSON.stringify(frame)).join("\r\n\n");
        resolve(new Response(body, { status, headers }));
      },
      reject,
    });
  });
  return { fetch, requests, last: () => requests.at(-1)! };
}

test("blocked binary WebSocket switches to JSON polling, batches commands and preempts only idle reads", async (t) => {
  const { fetch, requests, last } = server();
  const client = testClient({
    token: "secret", codec: msgpackCodec(), fallback: longPolling("/lp?x=1", { fetch }),
  }, "wss://cable.test/cable?tenant=app&jid=old");
  const sub = client.stream("news");
  const { identifier } = sub;
  const events: unknown[] = [];
  sub.on("message", (data) => events.push(data));
  FakeSocket.last.refuse();
  await setImmediate();
  assert.equal(last().url.href, "https://cable.test/lp?x=1&tenant=app&jid=secret");
  assert.equal(last().headers.has(POLL_ID), false);
  assert.equal(last().method, "POST");
  assert.equal(last().credentials, "same-origin");
  assert.equal(last().body, "");
  last().respond([welcome, { type: "ping", message: 42 }], { "X-Cabby-Poll-ID": "p1" });
  await setImmediate();
  assert.equal(client.state, "connected");
  assert.equal(client.sessionId, "abc");
  t.mock.timers.tick(49);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  assert.equal(last().headers.get(POLL_ID), "p1");
  assert.deepEqual(last().commands(), [{ command: "subscribe", identifier }, { command: "pong" }]);
  last().respond([{ type: "confirm_subscription", identifier }, { identifier, message: "one" }, { identifier, message: "two" }]);
  await setImmediate();
  assert.deepEqual(events, ["one", "two"]);
  t.mock.timers.tick(99);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  const idle = last();
  assert.equal(idle.body, "");
  assert.equal(sub.perform("read"), true);
  assert.equal(sub.whisper({ typing: true }), true);
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(idle.signal.aborted, true);
  const sending = last();
  assert.deepEqual(sending.commands(), [
    { command: "message", identifier, data: '{"action":"read"}' },
    { command: "whisper", identifier, data: { typing: true } },
  ]);
  sub.presence.join("a");
  t.mock.timers.tick(50);
  assert.equal(sending.signal.aborted, false);
  assert.equal(last(), sending);
  sending.respond([]);
  await setImmediate();
  t.mock.timers.tick(1);
  assert.deepEqual(last().commands(), [{ command: "join", identifier, presence: { id: "a" } }]);
  client.close();
  await setImmediate();
  assert.equal(last().signal.aborted, true);
  assert.equal(pendingTimers(), 0);
  assert.equal(requests.length, 5);
});

test("primary transport honors custom JWT parameter, header, credentials, cooldown and send buffer", async (t) => {
  const { fetch, last, requests } = server();
  const client = testClient({
    transport: longPolling("https://poll.test/lp", {
      fetch, tokenHeader: "Authorization", credentials: "include", cooldown: 12, sendBuffer: 5,
    }),
    tokenParam: "auth",
  }, "wss://example.test/cable?auth=token&room=1");
  await setImmediate();
  assert.equal(FakeSocket.instances.length, 0);
  assert.equal(last().url.href, "https://poll.test/lp?room=1");
  assert.equal(last().headers.get("Authorization"), "Bearer token");
  assert.equal(last().credentials, "include");
  last().respond([welcome], { [POLL_ID]: "one" });
  await setImmediate();
  t.mock.timers.tick(12);
  assert.equal(requests.length, 2);
  assert.equal(last().headers.get(POLL_ID), "one");
  client.stream("one");
  t.mock.timers.tick(5);
  assert.equal(requests.length, 3);
});

test("a polling 401 delivers token_expired before close and uses the fresh token on retry", async (t) => {
  const { fetch, last } = server();
  const client = testClient({
    fallback: longPolling("/lp", { fetch }), tokenParam: "jwt", token: "old", refreshToken: async () => "new",
  });
  FakeSocket.last.refuse();
  await setImmediate();
  assert.equal(last().url.search, "?jwt=old");
  last().respond([expired], {}, 401);
  await setImmediate();
  assert.equal(client.state, "connecting");
  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(last().url.search, "?jwt=new");
  assert.equal(FakeSocket.instances.length, 1);
  last().respond([welcome], { [POLL_ID]: "p" });
  await setImmediate();
  assert.equal(client.state, "connected");
  t.mock.timers.tick(100);
  last().respond([], {}, 401);
  await setImmediate();
  assert.equal(client.state, "closed");
  assert.equal(pendingTimers(), 0);
});

test("fallback restores a WebSocket session, catches up, retries HTTP failures and drops a moved sid", async (t) => {
  const { fetch, last } = server();
  const client = testClient({
    fallback: longPolling("/lp", { fetch }), reconnect: { minDelay: 10 },
  }, "ws://cable.test/cable?sid=old");
  const sub = client.channel("Chat");
  const { identifier } = sub;
  const messages: unknown[] = [];
  sub.on("message", (data) => messages.push(data));
  const ws = FakeSocket.last;
  ws.welcome(welcome.sid);
  ws.receive({ type: "confirm_subscription", identifier });
  ws.receive({ type: "ping", message: 12 });
  ws.receive({ identifier, message: 1, stream_id: "s", epoch: "e", offset: 1 });
  ws.drop();
  t.mock.timers.tick(10);
  assert.equal(FakeSocket.instances.length, 2);
  FakeSocket.last.refuse();
  await setImmediate();
  assert.equal(last().url.searchParams.get("sid"), welcome.sid);
  last().respond([{ ...welcome, restored: true, restored_ids: [identifier] }], { [POLL_ID]: "poll" });
  await setImmediate();
  assert.equal(client.restored, true);
  t.mock.timers.tick(50);
  assert.deepEqual(last().commands(), [{
    command: "history", identifier, history: { since: 12, streams: { s: { epoch: "e", offset: 1 } } },
  }]);
  last().respond([
    { identifier, message: 3, stream_id: "s", epoch: "e", offset: 3 },
    { identifier, message: 2, stream_id: "s", epoch: "e", offset: 2 },
    { type: "confirm_history", identifier },
  ]);
  await setImmediate();
  assert.deepEqual(messages, [1, 2, 3]);
  t.mock.timers.tick(100);
  last().reject(new Error("offline"));
  await setImmediate();
  assert.equal(client.state, "connecting");
  t.mock.timers.tick(10);
  await setImmediate();
  assert.equal(last().headers.has(POLL_ID), false);
  assert.equal(last().url.searchParams.get("sid"), welcome.sid);
  last().respond([{ type: "disconnect", reason: "session_moved", reconnect: true }], { [POLL_ID]: "new" });
  await setImmediate();
  t.mock.timers.tick(20);
  await setImmediate();
  assert.equal(last().url.searchParams.has("sid"), false);
  assert.equal(FakeSocket.instances.length, 2);
});

test("only consecutive pre-welcome failures count and an explicit connect starts with WebSocket", async (t) => {
  const { fetch, requests } = server();
  const client = testClient({ fallback: longPolling("/lp", { fetch }), fallbackAfter: 2, reconnect: { minDelay: 10 } });
  FakeSocket.last.refuse();
  t.mock.timers.tick(10);
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(10);
  FakeSocket.last.open();
  FakeSocket.last.drop();
  t.mock.timers.tick(20);
  assert.equal(FakeSocket.instances.length, 4);
  assert.equal(requests.length, 0);
  FakeSocket.last.refuse();
  await setImmediate();
  assert.equal(requests.length, 1);
  client.close();
  client.connect();
  assert.equal(FakeSocket.instances.length, 5);
  assert.equal(requests[0].signal.aborted, true);
});

test("a server refusal before welcome never triggers fallback", async () => {
  const { fetch, requests } = server();
  const client = testClient({ fallback: longPolling("/lp", { fetch }) });
  FakeSocket.last.open();
  FakeSocket.last.receive({ type: "disconnect", reason: "unauthorized", reconnect: false });
  FakeSocket.last.drop();
  await setImmediate();
  assert.equal(requests.length, 0);
  assert.equal(client.state, "closed");
});

test("falls back on constructor failure or a stalled WebSocket upgrade", async (t) => {
  const { fetch, requests } = server();
  const fallback = longPolling("/lp", { fetch });
  class Blocked extends FakeSocket {
    constructor(url: string) {
      super(url);
      throw new Error("blocked");
    }
  }
  testClient({ WebSocket: Blocked, fallback });
  await setImmediate();
  assert.equal(requests.length, 1);
  testClient({ fallback, pingInterval: 100 });
  t.mock.timers.tick(300);
  await setImmediate();
  assert.equal(FakeSocket.last.closedByClient, true);
  assert.equal(requests.length, 2);
});

test("quiet long polls outlast the stale timer without sending local pongs or moving the server clock", async (t) => {
  const { fetch, requests, last } = server();
  const client = testClient({ transport: longPolling("/lp", { fetch }), pingInterval: 100 });
  const sub = client.stream("one");
  await setImmediate();
  last().respond([welcome], { [POLL_ID]: "id" });
  await setImmediate();
  t.mock.timers.tick(50);
  last().respond([{ type: "confirm_subscription", identifier: sub.identifier }, { type: "ping", message: 123 }]);
  await setImmediate();
  t.mock.timers.tick(50);
  assert.deepEqual(last().commands(), [{ command: "pong" }]);
  last().respond([]);
  await setImmediate();
  for (let i = 0; i < 50; i++) t.mock.timers.tick(100);
  assert.equal(requests.length, 4);
  assert.equal(client.state, "connected");
  assert.equal(sub.syncedAt, 123);
  assert.equal(last().signal.aborted, false);
});

test("missing poll id and HTTP errors close without leaving timers or retrying when disabled", async () => {
  for (const status of [200, 503]) {
    const { fetch, last } = server();
    const client = testClient({ transport: longPolling("/lp", { fetch }), reconnect: false });
    await setImmediate();
    last().respond([welcome], {}, status);
    await setImmediate();
    assert.equal(client.state, "closed");
    assert.equal(pendingTimers(), 0);
  }
});

test("closing before the first microtask cancels the handshake", async () => {
  const { fetch, requests } = server();
  testClient({ transport: longPolling("/lp", { fetch }) }).close();
  await setImmediate();
  assert.equal(requests.length, 0);
});

test("the handshake times out before welcome and a stalled poll eventually stops local heartbeats", async (t) => {
  for (const frames of [[], [welcome]]) {
    const { fetch, last } = server();
    const client = testClient({ transport: longPolling("/lp", { fetch }), pingInterval: 1000, reconnect: false });
    await setImmediate();
    last().respond(frames, { [POLL_ID]: "id" });
    await setImmediate();
    for (let i = 0; i < (frames.length ? 65 : 3); i++) t.mock.timers.tick(1000);
    assert.equal(client.state, "closed");
    assert.equal(last().signal.aborted, true);
    assert.equal(pendingTimers(), 0);
  }
});

test("delivers complete lines before EOF and joins UTF-8 split across chunks", async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
  const fetch = async () => new Response(stream, { headers: { [POLL_ID]: "id" } });
  const client = testClient({ transport: longPolling("/lp", { fetch }) });
  const bytes = new TextEncoder().encode('{"type":"welcome","sid":"☃"}\n');
  writer.enqueue(bytes.slice(0, -4));
  await setImmediate();
  assert.equal(client.state, "connecting");
  writer.enqueue(bytes.slice(-4));
  await setImmediate();
  assert.equal(client.sessionId, "☃");
  writer.enqueue(new TextEncoder().encode('{"type":"disconnect","reason":"done","reconnect":false}'));
  writer.close();
  await setImmediate();
  assert.equal(client.state, "closed");
});
