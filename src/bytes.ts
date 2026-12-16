// Both wire formats use length-delimited UTF-8 and byte strings. Grow only on writes,
// and check lengths against the remaining input before advancing the read cursor.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function utf8(text: string): Uint8Array {
  // TextEncoder replaces unpaired surrogates, which could collapse distinct map keys.
  if (/[\uD800-\uDFFF]/u.test(text)) throw new TypeError("invalid Unicode string");
  return encoder.encode(text);
}

export function safeInteger(value: bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError("unsafe integer");
  return n;
}

export class Writer {
  #bytes = new Uint8Array(128);
  #view = new DataView(this.#bytes.buffer);
  #pos = 0;

  reserve(n: number): number {
    const pos = this.#pos;
    if (pos + n > this.#bytes.length) {
      const bytes = new Uint8Array(Math.max(pos + n, this.#bytes.length * 2));
      bytes.set(this.#bytes);
      this.#bytes = bytes;
      this.#view = new DataView(bytes.buffer);
    }
    this.#pos += n;
    return pos;
  }

  get view(): DataView {
    return this.#view;
  }

  byte(value: number): void {
    const pos = this.reserve(1);
    this.#bytes[pos] = value;
  }

  append(bytes: Uint8Array): void {
    const pos = this.reserve(bytes.length);
    this.#bytes.set(bytes, pos);
  }

  finish(): Uint8Array {
    return this.#bytes.slice(0, this.#pos);
  }
}

export class Reader {
  readonly view: DataView;
  readonly #bytes: Uint8Array;
  #pos = 0;

  constructor(input: ArrayBuffer | Uint8Array) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    this.#bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get left(): number {
    return this.#bytes.length - this.#pos;
  }

  take(n: number): number {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.left) throw new RangeError("truncated input");
    this.#pos += n;
    return this.#pos - n;
  }

  byte(): number {
    return this.view.getUint8(this.take(1));
  }

  bytes(n: number): Uint8Array {
    const start = this.take(n);
    return this.#bytes.subarray(start, this.#pos);
  }

  text(n: number): string {
    return decoder.decode(this.bytes(n));
  }
}
