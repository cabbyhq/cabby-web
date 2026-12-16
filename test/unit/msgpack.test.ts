import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMsgpack, encodeMsgpack, msgpackCodec } from "../../src/msgpack.ts";

const bytes = (...values: number[]) => Uint8Array.from(values);

test("MessagePack negotiates the extended or base protocol and accepts only map frames", () => {
  assert.equal(msgpackCodec().protocol, "actioncable-v1-ext-msgpack");
  assert.equal(msgpackCodec({ extended: false }).protocol, "actioncable-v1-msgpack");
  assert.equal(msgpackCodec().binary, true);
  for (const value of [1, null, [], "hello", bytes(1)]) {
    assert.equal(msgpackCodec().decode(encodeMsgpack(value)), undefined);
  }
  assert.equal(msgpackCodec().decode("{}"), undefined);
});

test("uses compact integer tags at every width and round-trips finite numbers", () => {
  for (const [value, tag] of [
    [-32, 0xe0], [-33, 0xd0], [-128, 0xd0], [-129, 0xd1], [-32768, 0xd1], [-32769, 0xd2],
    [-2147483648, 0xd2], [-2147483649, 0xd3], [Number.MIN_SAFE_INTEGER, 0xd3],
    [0, 0], [127, 127], [128, 0xcc], [255, 0xcc], [256, 0xcd], [65535, 0xcd], [65536, 0xce],
    [4294967295, 0xce], [4294967296, 0xcf], [Number.MAX_SAFE_INTEGER, 0xcf],
    [-0, 0xcb], [0.3, 0xcb], [Number.MIN_VALUE, 0xcb], [Number.MAX_VALUE, 0xcb],
  ]) {
    const packed = encodeMsgpack(value);
    assert.equal(packed[0], tag);
    assert.equal(decodeMsgpack(packed), value);
  }
  assert.equal(decodeMsgpack(bytes(0xca, 0x3f, 0xc0, 0, 0)), 1.5);
  assert.deepEqual(encodeMsgpack(-513), bytes(0xd1, 0xfd, 0xff));
});

test("round-trips nested UTF-8, binary and JSON data including special object keys", () => {
  const value = {
    "日本語": ["\ufeff☃️", "abc\0", null, true, false, { ["__proto__"]: { test: 1 }, constructor: "ok" }],
    data: bytes(0, 255, 41),
  };
  const encoded = encodeMsgpack(value);
  const padded = new Uint8Array(encoded.length + 2);
  padded.set(encoded, 1);
  assert.deepEqual(decodeMsgpack(padded.subarray(1, -1)), value);
  assert.deepEqual(decodeMsgpack(encoded.slice().buffer), value);
  assert.deepEqual(decodeMsgpack(encodeMsgpack(Object.create(null))), {});
  assert.deepEqual(decodeMsgpack(encodeMsgpack({ a: 1, b: undefined, nested: { x: true, y: undefined } })), {
    a: 1, nested: { x: true },
  });
  assert.deepEqual(encodeMsgpack("😀"), bytes(0xa4, 0xf0, 0x9f, 0x98, 0x80));
});

test("str, bin, array and map lengths cross their fixed, 8, 16 and 32 bit boundaries", () => {
  for (const n of [0, 15, 16, 31, 32, 255, 256, 65535, 65536]) {
    for (const value of ["x".repeat(n), new Uint8Array(n), Array(n).fill(null)]) {
      assert.deepEqual(decodeMsgpack(encodeMsgpack(value)), value);
    }
  }
  const map = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i, i]));
  assert.deepEqual(decodeMsgpack(encodeMsgpack(map)), map);
  assert.deepEqual(decodeMsgpack(bytes(0xdf, 0, 0, 0, 1, 0xa1, 97, 1)), { a: 1 });
});

test("reads fixed and variable extensions as signed types and bytes", () => {
  for (const header of [[0xd4], [0xc7, 1], [0xc8, 0, 1], [0xc9, 0, 0, 0, 1]]) {
    assert.deepEqual(decodeMsgpack(bytes(...header, 255, 5)), { type: -1, data: bytes(5) });
  }
});

test("rejects non-finite numbers, unsafe wire integers, malformed UTF-8 and unsupported values", () => {
  for (const value of [NaN, Infinity, -Infinity, undefined, 1n, new Date(), new Map(), () => {}]) {
    assert.throws(() => encodeMsgpack(value));
  }
  assert.throws(() => encodeMsgpack({ "\ud800": 1, "\ufffd": 2 }), /Unicode/);
  for (const data of [
    [0xca, 0x7f, 0x80, 0, 0], [0xcb, 0x7f, 0xf8, 0, 0, 0, 0, 0, 0],
    [0xcf, 0, 32, 0, 0, 0, 0, 0, 0], [0xd3, 0x80, 0, 0, 0, 0, 0, 0, 0],
    [0xa1, 255], [0xc1], [0x81, 0, 0], [0x81, 0x91, 0, 0], [0x82, 0xa1, 97, 0, 0xd9, 1, 97, 1],
  ]) assert.throws(() => decodeMsgpack(bytes(...data)));
});

test("rejects every truncation, trailing data and forged lengths before allocating", () => {
  const data = encodeMsgpack({ a: ["☃", -123456789, 1.25, bytes(1, 2), Number.MAX_SAFE_INTEGER] });
  for (let n = 0; n < data.length; n++) assert.throws(() => decodeMsgpack(data.subarray(0, n)));
  assert.throws(() => decodeMsgpack(bytes(...data, 1)), /trailing/);
  for (const tag of [0xc6, 0xc9, 0xdb, 0xdd, 0xdf]) {
    assert.throws(() => decodeMsgpack(bytes(tag, 255, 255, 255, 255, 1)), /truncated/);
  }
});

test("bounds container nesting in both directions at 128, including cycles", () => {
  let value: unknown = 0;
  for (let i = 0; i < 128; i++) value = [value];
  const data = encodeMsgpack(value);
  assert.deepEqual(decodeMsgpack(data), value);
  assert.throws(() => encodeMsgpack([value]), /deep/);
  assert.throws(() => decodeMsgpack(bytes(0x91, ...data)), /deep/);
  const cycle: unknown[] = [];
  cycle.push(cycle);
  assert.throws(() => encodeMsgpack(cycle), /deep/);
});
