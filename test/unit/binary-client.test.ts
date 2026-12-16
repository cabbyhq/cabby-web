import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { longPolling } from "../../src/long-polling.ts";
import { decodeMsgpack, encodeMsgpack, msgpackCodec } from "../../src/msgpack.ts";
import { protobufCodec } from "../../src/protobuf.ts";
import { FakeSocket } from "./fake-socket.ts";
import { T0, testClient, useMockedTime } from "./timers.ts";

useMockedTime();

class BinarySocket extends FakeSocket {
  binaryType = "blob";
  frames: Uint8Array[] = [];

  override send(data: string | Uint8Array): void {
    assert.ok(data instanceof Uint8Array);
    this.frames.push(data);
  }

  deliver(data: ArrayBuffer | Uint8Array | Blob): void {
    this.onmessage?.({ data });
  }
}

const last = () => FakeSocket.last as BinarySocket;

// Short, independently framed Reply fields for the scripted server.
function field(number: number, text: string | Uint8Array): number[] {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  assert.ok(bytes.length < 128);
  return [number * 8 + 2, bytes.length, ...bytes];
}

for (const codec of [msgpackCodec(), protobufCodec()]) {
  const reply = (frame: Record<string, unknown>, ...wire: number[]) =>
    codec.protocol.endsWith("msgpack") ? encodeMsgpack(frame) : Uint8Array.from(wire);

  test(`${codec.protocol} subscribes, performs, whispers, pongs and resumes from a signed position`, (t) => {
    const client = testClient({ WebSocket: BinarySocket, codec, token: "jwt", reconnect: { minDelay: 10 } });
    const sub = client.channel("Test");
    const { identifier } = sub;
    const id = field(2, identifier);
    const messages: unknown[] = [];
    const history: unknown[] = [];
    sub.on("message", (data, meta) => messages.push([data, meta]));
    sub.on("history", (result) => history.push(result));
    const socket = last();
    assert.equal(socket.binaryType, "arraybuffer");
    assert.deepEqual(socket.protocols, [codec.protocol, "cabby-token.jwt"]);
    socket.open(codec.protocol);
    socket.deliver(Uint8Array.of(0x81)); // malformed frame
    assert.equal(client.state, "connecting");
    const sid = "abc--signed+/=";
    socket.deliver(reply({ type: "welcome", sid }, 8, 1, ...field(9, sid)).slice().buffer);
    assert.equal(client.sessionId, "abc");
    assert.deepEqual(socket.frames.shift(), codec.encode({ command: "subscribe", identifier }));
    socket.deliver(reply({ type: "confirm_subscription", identifier }, 8, 4, ...id));
    assert.equal(sub.perform("speak", { text: "hi" }), true);
    assert.equal(sub.whisper({ typing: true }), true);
    socket.deliver(reply({ type: "ping", message: 42 }, 8, 3, 26, 1, 42));
    assert.deepEqual(socket.frames, [
      codec.encode({ command: "message", identifier, data: '{"text":"hi","action":"speak"}' }),
      codec.encode({ command: "whisper", identifier, data: { typing: true } }),
      codec.encode({ command: "pong" }),
    ]);
    const message = { ok: true };
    socket.deliver(reply(
      { identifier, message, stream_id: "s", epoch: "e", offset: 5 },
      ...id, ...field(3, encodeMsgpack(message)), ...field(6, "s"), ...field(7, "e"), 64, 5,
    ));
    assert.deepEqual(messages, [[message, { stream: "s", epoch: "e", offset: 5 }]]);
    socket.drop();
    t.mock.timers.tick(10);
    const restored = last();
    assert.equal(new URL(restored.url).searchParams.get("sid"), sid);
    restored.open(codec.protocol);
    restored.deliver(reply(
      { type: "welcome", sid, restored: true, restored_ids: [identifier] },
      8, 1, ...field(9, sid), 80, 1, ...field(11, identifier),
    ));
    assert.equal(client.restored, true);
    assert.deepEqual(restored.frames, [codec.encode({
      command: "history", identifier, history: { since: 42, streams: { s: { epoch: "e", offset: 5 } } },
    })]);
    restored.deliver(reply({ type: "confirm_history", identifier }, 8, 6, ...id));
    assert.deepEqual(history, [{ ok: true }]);
    restored.deliver(reply(
      { type: "disconnect", reason: "session_moved", reconnect: true },
      8, 2, ...field(4, "session_moved"), 40, 1,
    ));
    restored.drop();
    t.mock.timers.tick(10);
    assert.equal(new URL(last().url).searchParams.has("sid"), false);
  });

  test(`${codec.protocol} orders Blob, typed array and close events and refreshes expired tokens`, async (t) => {
    const client = testClient({ WebSocket: BinarySocket, codec, token: "old", refreshToken: () => "new" });
    const socket = last();
    socket.open(codec.protocol);
    socket.deliver(new Blob([reply({ type: "welcome", sid: "id" }, 8, 1, ...field(9, "id")).slice()]));
    socket.deliver(reply({ type: "disconnect", reason: "token_expired" }, 8, 2, ...field(4, "token_expired")));
    socket.drop();
    await setImmediate();
    assert.equal(client.sessionId, "id");
    t.mock.timers.tick(500);
    assert.deepEqual(last().protocols, [codec.protocol, "cabby-token.new"]);
  });
}

test("MessagePack carries presence with or without info and receives membership and info frames", async () => {
  const client = testClient({ WebSocket: BinarySocket, codec: msgpackCodec() });
  const sub = client.stream("s");
  const { identifier } = sub;
  const presence: unknown[] = [];
  sub.on("presence", (event) => presence.push(event));
  sub.presence.join("a");
  const socket = last();
  socket.open();
  socket.deliver(encodeMsgpack({ type: "welcome" }));
  assert.deepEqual(decodeMsgpack(socket.frames.shift()!), { command: "subscribe", identifier, presence: { id: "a" } });
  socket.deliver(encodeMsgpack({ type: "confirm_subscription", identifier }));
  assert.equal(sub.syncedAt, T0 / 1000);
  sub.presence.leave();
  sub.presence.join("b", { ok: true });
  const info = sub.presence.info();
  assert.deepEqual(socket.frames.map(decodeMsgpack), [
    { command: "leave", identifier },
    { command: "join", identifier, presence: { id: "b", info: { ok: true } } },
    { command: "presence", identifier },
  ]);
  const member = { id: "b", info: { ok: true } };
  socket.deliver(encodeMsgpack({ type: "presence", identifier, message: { type: "join", ...member } }));
  socket.deliver(encodeMsgpack({ type: "presence", identifier, message: { type: "info", total: 1, records: [member] } }));
  assert.deepEqual(presence, [{ type: "join", ...member }]);
  assert.deepEqual(await info, { total: 1, records: [member] });
});

test("Protobuf fails clearly when presence methods are called, including during HTTP fallback", async () => {
  const client = testClient({ WebSocket: BinarySocket, codec: protobufCodec() });
  const sub = client.stream("s");
  assert.throws(() => sub.presence.join("u1"), /not supported/);
  assert.throws(() => sub.presence.leave(), /not supported/);
  await assert.rejects(() => sub.presence.info(), /not supported/);
  const socket = last();
  socket.open();
  socket.deliver(Uint8Array.of(8, 1));
  const id = field(2, sub.identifier);
  socket.deliver(Uint8Array.of(8, 4, ...id));
  assert.throws(() => sub.presence.join("u1"), /not supported/);
  await assert.rejects(() => sub.presence.info(), /not supported/);

  const fetch: typeof globalThis.fetch = async () =>
    new Response('{"type":"welcome","sid":"p1"}\n', { headers: { "X-Anycable-Poll-ID": "p1" } });
  const fallbackClient = testClient({
    WebSocket: BinarySocket,
    codec: protobufCodec(),
    fallback: longPolling("/lp", { fetch }),
  });
  const fallbackSub = fallbackClient.stream("room");
  last().refuse();
  await setImmediate();
  assert.equal(fallbackClient.state, "connected");
  assert.throws(() => fallbackSub.presence.join("u1"), /not supported/);
  await assert.rejects(() => fallbackSub.presence.info(), /not supported/);
  fallbackClient.close();
  fallbackClient.connect();
  const ws = last();
  ws.open();
  ws.deliver(Uint8Array.of(8, 1));
  assert.equal(ws.frames.length, 1);
  fallbackClient.close();
});
