import { Reader, safeInteger, utf8, Writer } from "./bytes.ts";
import type { Codec } from "./client.ts";

const MAX_DEPTH = 128;

function finite(n: number): number {
  if (!Number.isFinite(n)) throw new RangeError("non-finite number");
  return n;
}

class Encoder extends Writer {
  // Integer payloads and length prefixes are big-endian. The signed and
  // unsigned variants have the same low bits, with different leading tags.
  #integer(tag: number, size: number, value: number): void {
    this.byte(tag);
    const at = this.reserve(size);
    if (size === 1) this.view.setUint8(at, value);
    else if (size === 2) this.view.setUint16(at, value);
    else if (size === 4) this.view.setUint32(at, value);
    else this.view.setBigInt64(at, BigInt(value));
  }

  #number(n: number): void {
    if (!Number.isSafeInteger(n) || Object.is(n, -0)) {
      this.byte(0xcb);
      const at = this.reserve(8);
      this.view.setFloat64(at, finite(n));
    } else if (n >= -32 && n < 128) this.byte(n);
    else if (n >= 0 && n <= 0xff) this.#integer(0xcc, 1, n);
    else if (n >= 0 && n <= 0xffff) this.#integer(0xcd, 2, n);
    else if (n >= 0 && n <= 0xffffffff) this.#integer(0xce, 4, n);
    else if (n >= -128 && n < 0) this.#integer(0xd0, 1, n);
    else if (n >= -32768 && n < 0) this.#integer(0xd1, 2, n);
    else if (n >= -2147483648 && n < 0) this.#integer(0xd2, 4, n);
    else this.#integer(n < 0 ? 0xd3 : 0xcf, 8, n);
  }

  #length(n: number, tag16: number): void {
    if (n > 0xffffffff) throw new RangeError("MessagePack length too large");
    if (n <= 0xffff) this.#integer(tag16, 2, n);
    else this.#integer(tag16 + 1, 4, n);
  }

  #string(value: string): void {
    const bytes = utf8(value);
    if (bytes.length < 32) this.byte(0xa0 + bytes.length);
    else if (bytes.length <= 255) this.#integer(0xd9, 1, bytes.length);
    else this.#length(bytes.length, 0xda);
    this.append(bytes);
  }

  write(value: unknown, depth = 0): void {
    if (value === null) return this.byte(0xc0);
    if (typeof value === "boolean") return this.byte(value ? 0xc3 : 0xc2);
    if (typeof value === "number") return this.#number(value);
    if (typeof value === "string") return this.#string(value);
    if (value instanceof Uint8Array) {
      if (value.length <= 255) this.#integer(0xc4, 1, value.length);
      else this.#length(value.length, 0xc5);
      return this.append(value);
    }
    if (depth >= MAX_DEPTH) throw new RangeError("MessagePack nesting too deep");
    if (Array.isArray(value)) {
      if (value.length < 16) this.byte(0x90 + value.length);
      else this.#length(value.length, 0xdc);
      for (const item of value) this.write(item, depth + 1);
    } else if (typeof value === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
      const entries = Object.entries(value).filter(([, item]) => item !== undefined);
      if (entries.length < 16) this.byte(0x80 + entries.length);
      else this.#length(entries.length, 0xde);
      for (const [key, item] of entries) {
        this.#string(key);
        this.write(item, depth + 1);
      }
    } else throw new TypeError("unsupported MessagePack value");
  }
}

class Decoder extends Reader {
  #u16(): number {
    return this.view.getUint16(this.take(2));
  }

  #u32(): number {
    return this.view.getUint32(this.take(4));
  }

  #key(): string {
    const tag = this.byte();
    if (tag >= 0xa0 && tag < 0xc0) return this.text(tag & 31);
    if (tag === 0xd9) return this.text(this.byte());
    if (tag === 0xda) return this.text(this.#u16());
    if (tag === 0xdb) return this.text(this.#u32());
    throw new TypeError("invalid map key");
  }

  #container(count: number, map: boolean, depth: number): unknown {
    if (depth >= MAX_DEPTH) throw new RangeError("MessagePack nesting too deep");
    if (count * (map ? 2 : 1) > this.left) throw new RangeError("truncated container");
    if (!map) {
      const items = [];
      for (let i = 0; i < count; i++) items.push(this.read(depth + 1));
      return items;
    }
    const result: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      const key = this.#key();
      if (Object.hasOwn(result, key)) throw new TypeError("duplicate map key");
      // Define even __proto__ as ordinary data.
      Object.defineProperty(result, key, {
        value: this.read(depth + 1), enumerable: true, writable: true, configurable: true,
      });
    }
    return result;
  }

  read(depth = 0): unknown {
    const tag = this.byte();
    if (tag <= 0x7f) return tag;
    if (tag >= 0xe0) return tag - 256;
    if (tag < 0x90) return this.#container(tag & 15, true, depth);
    if (tag < 0xa0) return this.#container(tag & 15, false, depth);
    if (tag < 0xc0) return this.text(tag & 31);
    switch (tag) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return this.bytes(this.byte());
      case 0xc5: return this.bytes(this.#u16());
      case 0xc6: return this.bytes(this.#u32());
      case 0xc7: case 0xc8: case 0xc9:
      case 0xd4: case 0xd5: case 0xd6: case 0xd7: case 0xd8: {
        const size = tag === 0xc7 ? this.byte() : tag === 0xc8 ? this.#u16() : tag === 0xc9 ? this.#u32() : 1 << (tag - 0xd4);
        return { type: this.view.getInt8(this.take(1)), data: this.bytes(size) };
      }
      case 0xca: return finite(this.view.getFloat32(this.take(4)));
      case 0xcb: return finite(this.view.getFloat64(this.take(8)));
      case 0xcc: return this.byte();
      case 0xcd: return this.#u16();
      case 0xce: return this.#u32();
      case 0xcf: return safeInteger(this.view.getBigUint64(this.take(8)));
      case 0xd0: return this.view.getInt8(this.take(1));
      case 0xd1: return this.view.getInt16(this.take(2));
      case 0xd2: return this.view.getInt32(this.take(4));
      case 0xd3: return safeInteger(this.view.getBigInt64(this.take(8)));
      case 0xd9: return this.text(this.byte());
      case 0xda: return this.text(this.#u16());
      case 0xdb: return this.text(this.#u32());
      case 0xdc: return this.#container(this.#u16(), false, depth);
      case 0xdd: return this.#container(this.#u32(), false, depth);
      case 0xde: return this.#container(this.#u16(), true, depth);
      case 0xdf: return this.#container(this.#u32(), true, depth);
      default: throw new TypeError("reserved MessagePack tag");
    }
  }
}

/** Encodes one value, including byte strings (Uint8Array). */
export function encodeMsgpack(value: unknown): Uint8Array {
  const encoder = new Encoder();
  encoder.write(value);
  return encoder.finish();
}

/** Reads exactly one value. Rejects invalid strings, unsafe integers and ambiguous maps. */
export function decodeMsgpack(data: ArrayBuffer | Uint8Array): unknown {
  const decoder = new Decoder(data);
  const value = decoder.read();
  if (decoder.left) throw new RangeError("trailing MessagePack bytes");
  return value;
}

export function msgpackCodec({ extended = true } = {}): Codec {
  return {
    protocol: extended ? "actioncable-v1-ext-msgpack" : "actioncable-v1-msgpack",
    binary: true,
    encode: encodeMsgpack,
    decode(data) {
      if (typeof data === "string") return;
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const tag = bytes[0];
      if ((tag >= 0x80 && tag < 0x90) || tag === 0xde || tag === 0xdf) {
        return decodeMsgpack(bytes) as Record<string, unknown>;
      }
      return undefined;
    },
  };
}
