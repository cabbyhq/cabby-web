import assert from "node:assert/strict";
import { test } from "node:test";
import { protobufCodec } from "../../src/protobuf.ts";

const extended = protobufCodec();
const base = protobufCodec({ extended: false });
const bytes = (...values: number[]) => Uint8Array.from(values);

test("negotiates Protobuf and decodes extended Reply welcome with repeated restored ids", () => {
  assert.equal(extended.protocol, "actioncable-v1-ext-protobuf");
  assert.equal(base.protocol, "actioncable-v1-protobuf");
  assert.equal(extended.binary, true);
  assert.equal(extended.decode("{}"), undefined);
  assert.deepEqual(extended.decode(bytes(8, 1, 74, 4, 97, 45, 45, 98, 80, 1, 90, 1, 120, 90, 1, 121)), {
    type: "welcome", sid: "a--b", restored: true, restored_ids: ["x", "y"],
  });
});

test("base Message round-trips all types, a MessagePack ping, a broadcast and disconnect", () => {
  for (const frame of [
    { type: "welcome" }, { type: "ping", message: 1700000000 },
    { type: "disconnect", reason: "token_expired", reconnect: false },
    { type: "confirm_subscription", identifier: "x" }, { type: "reject_subscription", identifier: "x" },
    { type: "confirm_history", identifier: "x" }, { type: "reject_history", identifier: "x" },
    { identifier: "x", message: { text: "😀", ok: true } },
  ]) assert.deepEqual(base.decode(base.encode(frame)), frame);
  assert.deepEqual(base.encode({ identifier: "x", message: null }), bytes(26, 1, 120, 42, 1, 192));
  assert.deepEqual(base.encode({ type: "disconnect", reason: "x", reconnect: true }), bytes(8, 2, 50, 1, 120, 56, 1));
});

test("extended Reply reads the server field numbers, stream positions, ping and history answers", () => {
  assert.deepEqual(extended.decode(bytes(8, 0, 18, 1, 120, 26, 2, 0xa1, 65, 50, 1, 115, 58, 1, 101, 64, 172, 2)), {
    identifier: "x", message: "A", stream_id: "s", epoch: "e", offset: 300,
  });
  assert.deepEqual(extended.decode(bytes(8, 3, 26, 1, 42)), { type: "ping", message: 42 });
  assert.deepEqual(extended.decode(bytes(8, 2, 34, 1, 120, 40, 1)), { type: "disconnect", reason: "x", reconnect: true });
  for (const [i, type] of ["confirm_subscription", "reject_subscription", "confirm_history", "reject_history"].entries()) {
    assert.deepEqual(extended.decode(bytes(8, i + 4, 18, 1, 120)), { type, identifier: "x" });
  }
});

test("both protocols send Message commands, JSON data and nested stream history maps", () => {
  for (const codec of [extended, base]) {
    for (const [index, command] of ["subscribe", "unsubscribe", "message", "history", "pong", "whisper"].entries()) {
      assert.deepEqual(codec.encode({ command }), bytes(16, index + 1));
    }
    const json = Array.from(new TextEncoder().encode('{"x":1}'));
    for (const data of [{ x: 1 }, '{"x":1}']) {
      assert.deepEqual(codec.encode({ command: "whisper", data }), bytes(16, 6, 34, json.length, ...json));
    }
    assert.deepEqual(codec.encode({
      command: "history", identifier: "x", history: { since: 300, streams: { s: { epoch: "e", offset: 150 } } },
    }), bytes(16, 4, 26, 1, 120, 66, 16, 8, 172, 2, 18, 11, 10, 1, 115, 18, 6, 18, 1, 101, 24, 150, 1));
    assert.deepEqual(codec.encode({ history: { since: -1 } }), bytes(66, 11, 8, ...Array(9).fill(255), 1));
  }
});

test("skips unknown fields and rejects malformed tags, truncation, overflow and bad message bytes", () => {
  assert.deepEqual(extended.decode(bytes(96, 1, 105, ...Array(8).fill(0), 114, 1, 0, 125, 0, 0, 0, 0, 8, 1)), {
    type: "welcome",
  });
  assert.deepEqual(extended.decode(bytes(8, 1, 8, 0, 18, 1, 120, 26, 0)), { identifier: "x" });
  for (const data of [
    [0], [15], [8, 128], [8, ...Array(9).fill(255), 2], [18, 5, 65], [18, 1, 255],
    [26, 1, 193], [64, ...Array(7).fill(128), 16], [64, ...Array(9).fill(255), 1], [74, 255, 255, 255, 255, 15],
  ]) assert.throws(() => extended.decode(bytes(...data)));
  assert.deepEqual(extended.encode({ history: { since: 300.9 } }), extended.encode({ history: { since: 300 } }));
  assert.throws(() => base.encode({ history: { since: Number.MAX_SAFE_INTEGER + 1 } }));
  assert.throws(() => base.encode({ command: "invalid" }));
  assert.throws(() => extended.encode({ command: "subscribe", identifier: "x", presence: { id: "u1" } }), /presence/);
});
