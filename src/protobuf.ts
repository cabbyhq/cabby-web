import { Reader, safeInteger, utf8, Writer } from "./bytes.ts";
import type { Codec } from "./client.ts";
import { decodeMsgpack, encodeMsgpack } from "./msgpack.ts";

// action_cable.proto. Zero is the default enum value on the wire.
const TYPES = [
  "no_type", "welcome", "disconnect", "ping", "confirm_subscription", "reject_subscription",
  "confirm_history", "reject_history",
];
const COMMANDS = ["unknown_command", "subscribe", "unsubscribe", "message", "history", "pong", "whisper"];

class Message extends Writer {
  #varint(value: number): void {
    if (!Number.isSafeInteger(value)) throw new RangeError("invalid int64");
    let n = BigInt.asUintN(64, BigInt(value));
    while (n >= 128n) {
      this.byte(Number(n & 127n) | 128);
      n >>= 7n;
    }
    this.byte(Number(n));
  }

  int(field: number, value: number): void {
    this.byte(field << 3);
    this.#varint(value);
  }

  enum(field: number, names: string[], value: unknown): void {
    const n = names.indexOf(value as string);
    if (n < 0) throw new TypeError("unknown Protobuf enum value");
    this.int(field, n);
  }

  bytes(field: number, value: Uint8Array): void {
    this.byte((field << 3) | 2);
    this.#varint(value.length);
    this.append(value);
  }

  text(field: number, value: unknown): void {
    if (typeof value !== "string") throw new TypeError("expected string");
    this.bytes(field, utf8(value));
  }
}

type History = { since?: number; streams?: Record<string, { epoch?: string; offset?: number }> };

function history(request: History): Uint8Array {
  const out = new Message();
  if (request.since !== undefined) out.int(1, Math.floor(request.since));
  for (const [name, { epoch, offset }] of Object.entries(request.streams ?? {})) {
    const stream = new Message();
    if (epoch !== undefined) stream.text(2, epoch);
    if (offset !== undefined) stream.int(3, offset);
    const entry = new Message();
    entry.text(1, name);
    entry.bytes(2, stream.finish());
    out.bytes(2, entry.finish());
  }
  return out.finish();
}

// Clients send Message for both protocols. Only the server's envelope changes.
function encode(frame: Record<string, unknown>): Uint8Array {
  if (frame.presence !== undefined) throw new TypeError("Protobuf codec does not support presence");
  const out = new Message();
  if (frame.type !== undefined) out.enum(1, TYPES, frame.type);
  if (frame.command !== undefined) out.enum(2, COMMANDS, frame.command);
  if (frame.identifier !== undefined) out.text(3, frame.identifier);
  if (frame.data !== undefined) out.text(4, typeof frame.data === "string" ? frame.data : JSON.stringify(frame.data));
  if (frame.message !== undefined) out.bytes(5, encodeMsgpack(frame.message));
  if (frame.reason !== undefined) out.text(6, frame.reason);
  if (frame.reconnect !== undefined) out.int(7, frame.reconnect ? 1 : 0);
  if (frame.history !== undefined) out.bytes(8, history(frame.history as History));
  return out.finish();
}

class Reply extends Reader {
  #varint(): bigint {
    let n = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const b = this.byte();
      if (shift === 63n && b > 1) throw new RangeError("varint overflow");
      n |= BigInt(b & 127) << shift;
      if (b < 128) break;
    }
    return n;
  }

  #skip(wire: number): void {
    switch (wire) {
      case 0: this.#varint(); break;
      case 1: this.take(8); break;
      case 2: this.take(Number(this.#varint())); break;
      case 5: this.take(4); break;
      default: throw new TypeError("invalid wire type");
    }
  }

  decode(extended: boolean): Record<string, unknown> | undefined {
    const frame: Record<string, unknown> = {};
    const ids: string[] = [];
    while (this.left) {
      const tag = Number(this.#varint());
      if (tag < 8 || tag > 0xffffffff) throw new RangeError("invalid Protobuf tag");
      const field = tag >>> 3;
      const wire = tag & 7;
      // Reply and base Message share the same five fields at different numbers.
      if (field === 1 && wire === 0) {
        const type = Number(this.#varint());
        if (!TYPES[type]) return;
        if (type) frame.type = TYPES[type];
        else delete frame.type;
      } else if (field === (extended ? 2 : 3) && wire === 2) {
        frame.identifier = this.text(Number(this.#varint()));
      } else if (field === (extended ? 3 : 5) && wire === 2) {
        const raw = this.bytes(Number(this.#varint()));
        if (raw.length) frame.message = decodeMsgpack(raw);
      } else if (field === (extended ? 4 : 6) && wire === 2) {
        frame.reason = this.text(Number(this.#varint()));
      } else if (field === (extended ? 5 : 7) && wire === 0) {
        frame.reconnect = this.#varint() !== 0n;
      } else if (extended && field === 6 && wire === 2) {
        frame.stream_id = this.text(Number(this.#varint()));
      } else if (extended && field === 7 && wire === 2) {
        frame.epoch = this.text(Number(this.#varint()));
      } else if (extended && field === 8 && wire === 0) {
        const offset = safeInteger(BigInt.asIntN(64, this.#varint()));
        if (offset < 0) throw new RangeError("negative offset");
        frame.offset = offset;
      } else if (extended && field === 9 && wire === 2) {
        frame.sid = this.text(Number(this.#varint()));
      } else if (extended && field === 10 && wire === 0) {
        frame.restored = this.#varint() !== 0n;
      } else if (extended && field === 11 && wire === 2) {
        ids.push(this.text(Number(this.#varint())));
      } else this.#skip(wire);
    }
    if (ids.length) frame.restored_ids = ids;
    return frame;
  }
}

export function protobufCodec({ extended = true } = {}): Codec {
  return {
    protocol: extended ? "actioncable-v1-ext-protobuf" : "actioncable-v1-protobuf",
    binary: true,
    presence: false,
    encode,
    decode(data) {
      if (typeof data !== "string") return new Reply(data).decode(extended);
      return undefined;
    },
  };
}
