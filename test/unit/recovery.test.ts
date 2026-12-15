import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { ConnectEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";
import { testClient, useMockedTime } from "./timers.ts";

useMockedTime();

const ROOM = '{"channel":"$pubsub","stream_name":"room"}';
const LOBBY = '{"channel":"$pubsub","stream_name":"lobby"}';
const q = (s: string) => JSON.stringify(s);

function setup(t: TestContext, sid = "sid-1") {
  t.mock.method(Math, "random", () => 0.5);
  const client = testClient({ reconnect: { minDelay: 100, maxDelay: 1000 } }, "ws://cable.test/cable?room=1");
  const connects: ConnectEvent[] = [];
  client.on("connect", (e) => connects.push(e));
  FakeSocket.last.welcome(sid);
  const reconnect = () => {
    FakeSocket.last.drop();
    t.mock.timers.tick(75);
    return FakeSocket.last;
  };
  return { client, socket: FakeSocket.last, reconnect, connects };
}

test("a reconnect presents the previous session id as the sid query parameter", (t) => {
  const { client, reconnect } = setup(t);
  assert.equal(client.sessionId, "sid-1");
  const next = reconnect();
  assert.equal(next.url, "ws://cable.test/cable?room=1&sid=sid-1");
  next.welcome("sid-2");
  assert.equal(reconnect().url, "ws://cable.test/cable?room=1&sid=sid-2");
});

test("a signed welcome exposes only the id and sends the full sid on reconnect", (t) => {
  const { client, reconnect } = setup(t, "sid-1--first--token");
  assert.equal(client.sessionId, "sid-1");
  const next = reconnect();
  assert.equal(new URL(next.url).searchParams.get("sid"), "sid-1--first--token");
  next.welcome("req---second", { restored: true });
  assert.equal(client.sessionId, "req-");
  const third = reconnect();
  assert.equal(new URL(third.url).searchParams.get("sid"), "req---second");
  third.welcome("--token");
  assert.equal(client.sessionId, undefined);
});

test("session_moved starts a fresh session and resubscribes", (t) => {
  const { client, socket, reconnect, connects } = setup(t, "sid-1--first");
  const disconnects: unknown[] = [];
  client.on("disconnect", (event) => disconnects.push(event));
  const room = client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ type: "disconnect", reason: "session_moved", reconnect: true });

  const next = reconnect();
  assert.deepEqual(disconnects, [{ reason: "session_moved", willReconnect: true }]);
  assert.equal(client.sessionId, undefined);
  assert.equal(next.url, "ws://cable.test/cable?room=1");
  next.welcome("sid-2--second");
  assert.deepEqual(connects.at(-1), { restored: false, reconnected: true });
  assert.equal(client.sessionId, "sid-2");
  assert.equal(JSON.parse(next.sent[0]!).command, "subscribe");
  next.receive({ type: "confirm_subscription", identifier: ROOM });
  assert.equal(room.state, "subscribed");
  assert.equal(new URL(reconnect().url).searchParams.get("sid"), "sid-2--second");
});

test("session_moved also removes a sid supplied in the original URL", () => {
  const client = testClient({ reconnect: false }, "ws://cable.test/cable?room=1&sid=sid-1--original");
  FakeSocket.last.welcome("sid-1--first");
  FakeSocket.last.receive({ type: "disconnect", reason: "session_moved", reconnect: true });
  FakeSocket.last.drop();
  assert.equal(client.state, "closed");
  client.connect();
  assert.equal(FakeSocket.last.url, "ws://cable.test/cable?room=1");
});

test("a restored session keeps its subscriptions and asks only for the missed messages", (t) => {
  const { client, socket, connects } = setup(t);
  const room = client.stream("room");
  const lobby = client.stream("lobby");
  const subscribed: unknown[] = [];
  room.on("subscribe", (e) => subscribed.push(e));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ type: "confirm_subscription", identifier: LOBBY });
  socket.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 7 });
  t.mock.timers.tick(2000);
  socket.receive({ type: "ping", message: 1700000002 });
  lobby.unsubscribe(); // sent on the open socket
  const later = client.stream("later"); // made while connected, so sent now too
  socket.takeSent();
  socket.drop();
  const gone = client.stream("gone"); // made while disconnected
  gone.unsubscribe();
  t.mock.timers.tick(75);
  const next = FakeSocket.last;

  next.welcome("sid-2", { restored: true, restored_ids: [ROOM, LOBBY] });
  assert.equal(client.restored, true);
  assert.deepEqual(connects.at(-1), { restored: true, reconnected: true });
  assert.equal(room.state, "subscribed");
  assert.deepEqual(subscribed.at(-1), { restored: true });
  assert.deepEqual(next.takeSent(), [
    `{"command":"history","identifier":${q(ROOM)},"history":{"since":1700000002,"streams":{"room":{"epoch":"e1","offset":7}}}}`,
    `{"command":"unsubscribe","identifier":${q(LOBBY)}}`,
    `{"command":"subscribe","identifier":${q(later.identifier)}}`,
  ]);
});

test("a session that is not restored resubscribes with the stream positions it has seen", (t) => {
  const { client, socket, reconnect, connects } = setup(t);
  const room = client.stream("room");
  const fresh = client.stream("fresh");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 3 });
  socket.receive({ identifier: ROOM, message: "m2", stream_id: "other", epoch: "e1", offset: 9 });
  socket.takeSent();
  const next = reconnect();
  room.presence.join("u1", "Ann");
  assert.deepEqual(next.sent, []);

  next.welcome("sid-2");
  assert.equal(client.restored, false);
  assert.deepEqual(connects.at(-1), { restored: false, reconnected: true });
  assert.deepEqual(next.takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":1700000000,"streams":{"room":{"epoch":"e1","offset":3},"other":{"epoch":"e1","offset":9}}},"presence":{"id":"u1","info":"Ann"}}`,
    `{"command":"subscribe","identifier":${q(fresh.identifier)}}`,
  ]);
});

test("the history request asks from the highest offset, whatever order the messages came in", (t) => {
  const { client, socket, reconnect } = setup(t);
  client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  for (const offset of [41, 43, 42]) {
    socket.receive({ identifier: ROOM, message: offset, stream_id: "room", epoch: "e1", offset });
  }
  const next = reconnect();
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  assert.deepEqual(next.takeSent(), [
    `{"command":"history","identifier":${q(ROOM)},"history":{"since":1700000000,"streams":{"room":{"epoch":"e1","offset":43}}}}`,
  ]);
});

test("the history baseline uses the server's clock from its pings", (t) => {
  const { client, socket, reconnect } = setup(t);
  client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  // The server's clock runs 100 s behind this one.
  socket.receive({ type: "ping", message: 1699999900 });
  t.mock.timers.tick(1500);
  socket.takeSent();
  const next = reconnect();
  next.welcome("sid-2");
  assert.deepEqual(next.takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":1699999900}}`,
  ]);
});

test("a subscription confirmed after the last ping uses the estimated server time", (t) => {
  const { client, socket, reconnect } = setup(t);
  socket.receive({ type: "ping", message: 1699999900 });
  t.mock.timers.tick(5000);
  client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.takeSent();
  const next = reconnect();
  next.welcome("sid-2");
  assert.deepEqual(next.takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":1699999905}}`,
  ]);
});

test("missed messages are put in stream order and duplicates are dropped", (t) => {
  const { client, socket, reconnect } = setup(t);
  const room = client.stream("room");
  const got: unknown[] = [];
  room.on("message", (data) => got.push(data));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 1 });
  const next = reconnect();
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });

  // A live message can arrive before the backlog the history request returns.
  next.receive({ identifier: ROOM, message: "m4", stream_id: "room", epoch: "e1", offset: 4 });
  next.receive({ identifier: ROOM, message: "whisper" });
  next.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 1 });
  next.receive({ identifier: ROOM, message: "m2", stream_id: "room", epoch: "e1", offset: 2 });
  next.receive({ identifier: ROOM, message: "m3", stream_id: "room", epoch: "e1", offset: 3 });
  next.receive({ identifier: ROOM, message: "m4", stream_id: "room", epoch: "e1", offset: 4 });
  assert.deepEqual(got, ["m1"], "held until the history is complete");
  const history: unknown[] = [];
  room.on("history", (e) => history.push(e));
  next.receive({ type: "confirm_history", identifier: ROOM });
  // Each stream's messages are sorted by offset in the places they arrived in.
  assert.deepEqual(got, ["m1", "whisper", "m2", "m3", "m4"]);
  assert.deepEqual(history, [{ ok: true }]);
  next.receive({ identifier: ROOM, message: "m5", stream_id: "room", epoch: "e1", offset: 5 });
  assert.deepEqual(got, ["m1", "whisper", "m2", "m3", "m4", "m5"]);
});

test("a rejected history request is reported and the held messages are delivered", (t) => {
  const { client, socket, reconnect } = setup(t);
  const room = client.stream("room");
  const got: unknown[] = [];
  const history: unknown[] = [];
  room.on("message", (data) => got.push(data));
  room.on("history", (e) => history.push(e));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  const next = reconnect();
  next.welcome("sid-2");
  next.receive({ type: "confirm_subscription", identifier: ROOM });
  next.receive({ identifier: ROOM, message: "live", stream_id: "room", epoch: "e2", offset: 1 });
  assert.deepEqual(got, []);
  next.receive({ type: "reject_history", identifier: ROOM });
  assert.deepEqual(got, ["live"]);
  assert.deepEqual(history, [{ ok: false }]);
});

test("held messages are delivered when the connection drops during a history request", (t) => {
  const { client, socket, reconnect } = setup(t);
  const room = client.stream("room");
  const got: unknown[] = [];
  room.on("message", (data) => got.push(data));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  const next = reconnect();
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  next.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 1 });
  next.drop();
  assert.deepEqual(got, ["m1"]);
});

test("the baseline stays where it was when a history request did not finish", (t) => {
  const { client, socket, reconnect } = setup(t);
  client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  const next = reconnect();
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  t.mock.timers.tick(4000);
  next.receive({ type: "ping", message: 1700000004 });
  next.takeSent();
  const third = reconnect();
  third.welcome("sid-3", { restored: true, restored_ids: [ROOM] });
  assert.deepEqual(third.takeSent(), [`{"command":"history","identifier":${q(ROOM)},"history":{"since":1700000000}}`]);
});

test("a joined presence is joined again after a restored reconnect", (t) => {
  const { client, socket, reconnect } = setup(t);
  const room = client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  room.presence.join("u1", { name: "Ann" });
  socket.takeSent();
  const next = reconnect();
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  assert.deepEqual(next.takeSent(), [
    `{"command":"history","identifier":${q(ROOM)},"history":{"since":1700000000}}`,
    `{"command":"join","identifier":${q(ROOM)},"presence":{"id":"u1","info":{"name":"Ann"}}}`,
  ]);
});

test("a rejected subscription is not tried again on reconnect", (t) => {
  const { client, socket, reconnect } = setup(t);
  client.signedStream("bad--sig");
  socket.receive({ type: "reject_subscription", identifier: '{"channel":"$pubsub","signed_stream_name":"bad--sig"}' });
  const next = reconnect();
  next.welcome("sid-2");
  assert.deepEqual(next.sent, []);
});

test("a subscription that never got a confirmation is sent again without history", (t) => {
  const { client, reconnect } = setup(t);
  client.stream("room");
  const next = reconnect();
  next.welcome("sid-2");
  assert.deepEqual(next.takeSent(), [`{"command":"subscribe","identifier":${q(ROOM)}}`]);
});
