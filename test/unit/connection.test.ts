import { test } from "node:test";
import assert from "node:assert/strict";

import type { ClientOptions, DisconnectEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";
import { testClient, useMockedTime } from "./timers.ts";

const URL = "ws://cable.test/cable";

useMockedTime();

function client(options: ClientOptions = {}, url = URL) {
  return testClient(options, url);
}

function disconnects(c: ReturnType<typeof client>): DisconnectEvent[] {
  const events: DisconnectEvent[] = [];
  c.on("disconnect", (e) => events.push(e));
  return events;
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

test("opens one socket with the extended Action Cable protocol and no token", () => {
  const c = client();
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(FakeSocket.last.url, URL);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);
  assert.equal(c.state, "connecting");
});

test("does not connect before connect() when autoConnect is false", () => {
  const c = client({ autoConnect: false });
  assert.equal(FakeSocket.instances.length, 0);
  assert.equal(c.state, "idle");
  c.connect();
  assert.equal(FakeSocket.instances.length, 1);
});

test("resolves a relative URL against the page location", (t) => {
  const g = globalThis as { location?: { href: string } };
  g.location = { href: "https://app.test/rooms/1" };
  t.after(() => delete g.location);
  client({}, "/cable");
  assert.equal(FakeSocket.last.url, "wss://app.test/cable");
});

test("sends a token as the cabby-token. subprotocol", () => {
  client({ token: "a.b.c" });
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json", "cabby-token.a.b.c"]);
});

test("asks a token function for a token before each connection", async () => {
  let n = 0;
  client({ token: async () => `t${++n}` });
  assert.equal(FakeSocket.instances.length, 0);
  await flush();
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json", "cabby-token.t1"]);
});

test("the welcome connects the client and keeps the session id", () => {
  const c = client();
  const connects: unknown[] = [];
  c.on("connect", (e) => connects.push(e));
  FakeSocket.last.welcome("abc");
  assert.equal(c.state, "connected");
  assert.equal(c.sessionId, "abc");
  assert.equal(c.restored, false);
  assert.deepEqual(connects, [{ restored: false, reconnected: false }]);
});

test("answers a ping with a pong", () => {
  client();
  const socket = FakeSocket.last;
  socket.welcome();
  socket.receive({ type: "ping", message: 1700000000 });
  assert.deepEqual(socket.takeSent(), ['{"command":"pong"}']);
});

test("ignores frames that are not JSON objects", () => {
  const c = client();
  FakeSocket.last.welcome();
  FakeSocket.last.receive("not json");
  FakeSocket.last.receive("42");
  assert.equal(c.state, "connected");
});

test("reconnects with backoff and jitter, and resets the backoff after a welcome", (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const c = client({ reconnect: { minDelay: 1000, maxDelay: 5000 } });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  assert.deepEqual(events, [{ reason: "closed", willReconnect: true }]);
  assert.equal(c.state, "connecting");

  // Delays: min(max, min * 2^n) scaled by 0.5 + random / 2 (0.75 here).
  const expected = [750, 1500, 3000, 3750, 3750];
  for (const delay of expected) {
    const count = FakeSocket.instances.length;
    t.mock.timers.tick(delay - 1);
    assert.equal(FakeSocket.instances.length, count, `no attempt before ${delay}ms`);
    t.mock.timers.tick(1);
    assert.equal(FakeSocket.instances.length, count + 1, `an attempt after ${delay}ms`);
    FakeSocket.last.refuse();
  }
  assert.equal(events.length, 1, "refused attempts are not reported as disconnects");

  t.mock.timers.tick(3750);
  FakeSocket.last.welcome("s2");
  FakeSocket.last.drop();
  const count = FakeSocket.instances.length;
  t.mock.timers.tick(750);
  assert.equal(FakeSocket.instances.length, count + 1);
});

test("jitter spreads the delay between half and all of the backoff", (t) => {
  t.mock.method(Math, "random", () => 0);
  client({ reconnect: { minDelay: 1000, maxDelay: 5000 } });
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(499);
  assert.equal(FakeSocket.instances.length, 1);
  t.mock.timers.tick(1);
  assert.equal(FakeSocket.instances.length, 2);
});

test("does not reconnect when reconnect is false", (t) => {
  const c = client({ reconnect: false });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "closed");
  assert.deepEqual(events, [{ reason: "closed", willReconnect: false }]);
});

test("a server disconnect with reconnect false stops the client", (t) => {
  const c = client();
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.receive({ type: "disconnect", reason: "remote", reconnect: false });
  FakeSocket.last.drop(1000);
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "closed");
  assert.deepEqual(events, [{ reason: "remote", willReconnect: false }]);
});

test("a refused connection (unauthorized) before any welcome stops the client", (t) => {
  const c = client({ token: "bad" });
  const events = disconnects(c);
  FakeSocket.last.open();
  FakeSocket.last.receive({ type: "disconnect", reason: "unauthorized", reconnect: false });
  FakeSocket.last.drop(1000);
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "closed");
  assert.deepEqual(events, [{ reason: "unauthorized", willReconnect: false }]);
});

test("a server disconnect with reconnect true reconnects", (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const c = client({ reconnect: { minDelay: 100, maxDelay: 1000 } });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.receive({ type: "disconnect", reason: "server_restart", reconnect: true });
  FakeSocket.last.drop(1000);
  assert.deepEqual(events, [{ reason: "server_restart", willReconnect: true }]);
  t.mock.timers.tick(75);
  assert.equal(FakeSocket.instances.length, 2);
});

test("an expired token is refreshed through the token function and the client reconnects", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let n = 0;
  const c = client({ token: () => `t${++n}` });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.receive({ type: "disconnect", reason: "token_expired", reconnect: false });
  FakeSocket.last.drop(1000);
  assert.deepEqual(events, [{ reason: "token_expired", willReconnect: true }]);
  t.mock.timers.tick(374);
  assert.equal(FakeSocket.instances.length, 1, "waits for the backoff");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(FakeSocket.instances.length, 2);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json", "cabby-token.t2"]);
});

test("an expired fixed token stops the client", (t) => {
  const c = client({ token: "fixed" });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  FakeSocket.last.receive({ type: "disconnect", reason: "token_expired", reconnect: false });
  FakeSocket.last.drop(1000);
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  assert.deepEqual(events, [{ reason: "token_expired", willReconnect: false }]);
});

const FAST = { minDelay: 100, maxDelay: 1000 };

const expire = (socket: FakeSocket) => {
  socket.receive({ type: "disconnect", reason: "token_expired", reconnect: false });
  socket.drop(1000);
};

const tokenOf = (socket: FakeSocket) => socket.protocols.find((p) => p.startsWith("cabby-token."))?.slice(12);

test("refreshToken gives the token after token_expired, and the client keeps it", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({ token: "old", refreshToken: async () => `new${++calls}`, reconnect: FAST });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  assert.equal(calls, 0, "not asked for the first connection");

  expire(FakeSocket.last);
  assert.deepEqual(events, [{ reason: "token_expired", willReconnect: true }]);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(calls, 1);
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(tokenOf(FakeSocket.last), "new1");

  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(75);
  await flush();
  assert.equal(calls, 1, "a dropped connection is not an expired token");
  assert.equal(tokenOf(FakeSocket.last), "new1");
});

test("refreshToken wins over a token function after token_expired", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  client({ token: () => "from-the-function", refreshToken: () => "refreshed", reconnect: FAST });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(tokenOf(FakeSocket.last), "refreshed");
});

test("a failing refreshToken is asked again after the backoff", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({
    token: "old",
    reconnect: FAST,
    refreshToken: async () => {
      if (++calls === 1) throw new Error("offline");
      return "fresh";
    },
  });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  await flush();
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "connecting");
  t.mock.timers.tick(150);
  await flush();
  assert.equal(calls, 2);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("a refreshToken with no token connects without one", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  client({ token: "old", refreshToken: async () => undefined, reconnect: FAST });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);
});

test("a refreshToken with no token also drops the expired token from the URL", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  client({ refreshToken: async () => undefined, reconnect: FAST }, `${URL}?tenant=acme&jid=old`);
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(FakeSocket.last.url, `${URL}?tenant=acme&sid=sid-1`);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);
});

test("a refreshed token replaces the one in the URL, named by tokenParam", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  client({ refreshToken: () => "fresh", tokenParam: "token", reconnect: FAST }, `${URL}?token=old&jid=kept`);
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.last.url, `${URL}?token=fresh&jid=kept`);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("a refresh leaves a URL without the token parameter as it is", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const url = `${URL}?room=a%20b`;
  client({ refreshToken: async () => undefined, reconnect: FAST }, url);
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(FakeSocket.last.url, url);
});

test("token_expired after a refresh that gave no token stops the client", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({ token: "old", refreshToken: async () => void calls++, reconnect: FAST });
  const events = disconnects(c);
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.instances.length, 2);

  expire(FakeSocket.last);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(calls, 1, "no new token to ask for: the refresh gave none");
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(c.state, "closed");
  assert.deepEqual(events, [{ reason: "token_expired", willReconnect: false }]);
});

test("after a refresh that gave no token, a dropped connection reconnects without one", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const c = client({ token: "old", refreshToken: async () => undefined, reconnect: FAST });
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.instances.length, 3);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);
  assert.equal(c.state, "connecting");
});

test("a connection made after a refresh that gave no token refreshes again on the next token_expired", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  client({ token: "old", refreshToken: () => (++calls === 1 ? undefined : "fresh"), reconnect: FAST });
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  FakeSocket.last.welcome(); // a cookie the refresh renewed was enough
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(calls, 2);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("connect() after the client stopped on token_expired asks refreshToken first", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({ token: "old", refreshToken: () => (++calls < 3 ? undefined : "fresh"), reconnect: FAST });
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  expire(FakeSocket.last);
  assert.equal(c.state, "closed");
  assert.equal(calls, 1);

  c.connect(); // the page has a token again
  await flush();
  assert.equal(calls, 2, "connect() refreshes once");
  assert.equal(FakeSocket.instances.length, 3);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);

  c.close();
  c.connect(); // the refresh gave none, so connect() asks once more
  await flush();
  assert.equal(calls, 3);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("connect() after a token_expired stop with reconnect: false asks refreshToken", async () => {
  let calls = 0;
  const c = client({ token: "old", refreshToken: () => `new${++calls}`, reconnect: false });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  assert.equal(c.state, "closed");
  c.connect();
  await flush();
  assert.equal(calls, 1);
  assert.equal(tokenOf(FakeSocket.last), "new1");
});

test("connect() after close() during the backoff of a token_expired asks refreshToken", async () => {
  let calls = 0;
  const c = client({ token: "old", refreshToken: () => `new${++calls}`, reconnect: FAST });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  c.close();
  c.connect();
  await flush();
  assert.equal(calls, 1);
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(tokenOf(FakeSocket.last), "new1");
});

test("connect() after close() while refreshToken was pending asks it again", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const pending: ((token: string) => void)[] = [];
  const c = client(
    { refreshToken: () => new Promise<string>((resolve) => pending.push(resolve)), reconnect: FAST },
    `${URL}?jid=old`,
  );
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(pending.length, 1);
  c.close();
  pending[0]!("late");
  await flush();
  c.connect();
  await flush();
  assert.equal(pending.length, 2);
  assert.equal(FakeSocket.instances.length, 1, "no dial with the expired token");
  pending[1]!("fresh");
  await flush();
  assert.equal(FakeSocket.last.url, `${URL}?jid=fresh&sid=sid-1`);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("connect(), close() and connect() again after a stop on a refresh with no token still refreshes", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const pending: ((token: string | undefined) => void)[] = [];
  const c = client({
    token: "old",
    reconnect: FAST,
    refreshToken: () => new Promise<string | undefined>((resolve) => pending.push(resolve)),
  });
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  pending[0]!(undefined);
  await flush();
  expire(FakeSocket.last);
  assert.equal(c.state, "closed");

  c.connect(); // asks refreshToken, which is still pending when the client closes
  await flush();
  c.close();
  c.connect();
  await flush();
  assert.equal(pending.length, 3);
  assert.equal(FakeSocket.instances.length, 2, "no dial without asking first");
  pending[2]!("fresh");
  await flush();
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("connect() after an unauthorized stop that followed a refresh with no token asks refreshToken", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({ token: "old", refreshToken: () => (++calls === 1 ? undefined : "fresh"), reconnect: FAST });
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  FakeSocket.last.receive({ type: "disconnect", reason: "unauthorized", reconnect: false });
  FakeSocket.last.drop(1000);
  assert.equal(c.state, "closed");
  c.connect();
  await flush();
  assert.equal(calls, 2);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("a failing token function counts as a failed attempt", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  let n = 0;
  client({
    token: async () => {
      if (++n === 1) throw new Error("offline");
      return "ok";
    },
    reconnect: { minDelay: 100, maxDelay: 1000 },
  });
  await flush();
  await flush();
  assert.equal(FakeSocket.instances.length, 0);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(FakeSocket.instances.length, 1);
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json", "cabby-token.ok"]);
});

test("a connection that misses pings is closed and reopened", (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const c = client({ pingInterval: 1000, missedPings: 2, reconnect: { minDelay: 100, maxDelay: 1000 } });
  const events = disconnects(c);
  const socket = FakeSocket.last;
  socket.welcome();
  t.mock.timers.tick(2500);
  socket.receive({ type: "ping", message: 1700000000 });
  t.mock.timers.tick(2999);
  assert.equal(socket.closedByClient, false, "still alive one interval after the last frame");
  t.mock.timers.tick(1);
  assert.equal(socket.closedByClient, true);
  assert.deepEqual(events, [{ reason: "stale", willReconnect: true }]);
  t.mock.timers.tick(75);
  assert.equal(FakeSocket.instances.length, 2);
});

test("a socket that opens but never sends a welcome is treated as stale", (t) => {
  client({ pingInterval: 1000, missedPings: 1 });
  const socket = FakeSocket.last;
  socket.open();
  t.mock.timers.tick(2000);
  assert.equal(socket.closedByClient, true);
});

test("close() stops the client and connect() starts it again", (t) => {
  const c = client();
  const events = disconnects(c);
  const socket = FakeSocket.last;
  socket.welcome();
  c.close();
  assert.equal(socket.closedByClient, true);
  assert.equal(c.state, "closed");
  assert.deepEqual(events, [{ reason: "client", willReconnect: false }]);
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  c.connect();
  assert.equal(FakeSocket.instances.length, 2);
});

test("close() during a backoff wait cancels the reconnect", (t) => {
  const c = client();
  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  c.close();
  t.mock.timers.tick(60_000);
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "closed");
});

test("events from a replaced socket are ignored", () => {
  const c = client();
  const old = FakeSocket.last;
  old.welcome("s1");
  c.close();
  c.connect();
  old.receive({ type: "welcome", sid: "late" });
  assert.equal(c.state, "connecting");
  assert.equal(c.sessionId, "s1");
});

test("a listener that throws does not break the client", (t) => {
  const c = client();
  const seen: string[] = [];
  c.on("connect", () => {
    throw new Error("listener failure");
  });
  c.on("connect", () => seen.push("second"));
  FakeSocket.last.welcome();
  assert.deepEqual(seen, ["second"]);
  assert.equal(c.state, "connected");
  assert.throws(() => t.mock.timers.tick(0), /listener failure/);
});

test("on() returns a function that removes the listener", () => {
  const c = client();
  let n = 0;
  const off = c.on("connect", () => n++);
  off();
  FakeSocket.last.welcome();
  assert.equal(n, 0);
});
