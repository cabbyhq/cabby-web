import type { TransportFactory, WebSocketLike } from "./client.ts";

export interface LongPollingOptions {
  /** Milliseconds between idle polls (default 100). */
  cooldown?: number;
  /** Milliseconds to batch commands before sending (default 50). */
  sendBuffer?: number;
  /** Fetch credentials mode (default "same-origin"). */
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
  /** Send the JWT in this header instead of the query string. Authorization uses Bearer. */
  tokenHeader?: string;
}

const POLL_ID = "X-Anycable-Poll-ID";
const POLL_ID_RE = /^[\x21-\x7e]+$/;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** Opens a fresh HTTP polling session for each connection attempt. */
export function longPolling(endpoint: string, options: LongPollingOptions = {}): TransportFactory {
  return ({ url, token, tokenParam, pingInterval }) => {
    const cable = new URL(url);
    cable.protocol = cable.protocol.replace(/^ws/, "http");
    const target = new URL(endpoint, cable);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error("long polling endpoint must use http or https");
    }
    if (cable.protocol === "https:" && target.protocol !== "https:") {
      throw new Error("cannot use http long polling with a wss cable URL");
    }
    for (const [name, value] of cable.searchParams) target.searchParams.set(name, value);
    const headers = new Headers();
    const jwt = token || target.searchParams.get(tokenParam) || undefined;
    if (options.tokenHeader) {
      target.searchParams.delete(tokenParam);
      if (jwt) {
        headers.set(options.tokenHeader, options.tokenHeader.toLowerCase() === "authorization" ? "Bearer " + jwt : jwt);
      }
    } else if (jwt) {
      target.searchParams.set(tokenParam, jwt);
    }
    return new PollingSocket(target, headers, options, pingInterval);
  };
}

class PollingSocket implements WebSocketLike {
  onopen: WebSocketLike["onopen"] = null;
  onmessage: WebSocketLike["onmessage"] = null;
  onerror: WebSocketLike["onerror"] = null;
  onclose: WebSocketLike["onclose"] = null;

  readonly #url: URL;
  readonly #headers: Headers;
  readonly #options: LongPollingOptions;
  readonly #interval: number;
  #id: string | null = null;
  #closed = false;
  #queue: string[] = [];
  #active?: AbortController;
  #idle = false;
  #timer?: ReturnType<typeof setTimeout>;
  #heartbeat?: ReturnType<typeof setTimeout>;
  #localPing = false;
  #lastResponse = 0;

  constructor(url: URL, headers: Headers, options: LongPollingOptions, interval: number) {
    this.#url = url;
    this.#headers = headers;
    this.#options = options;
    this.#interval = interval;
    // Install event handlers first, even for a fetch implementation that throws.
    queueMicrotask(() => this.#poll());
  }

  send(data: string): void {
    if (this.#closed || !this.#id) throw new Error("polling session is not open");
    if (this.#localPing && data === '{"command":"pong"}') return;
    if (this.#queue.push(data) === 1) this.#schedule(this.#options.sendBuffer ?? 50);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#heartbeat);
    clearTimeout(this.#timer);
    this.#active?.abort();
    this.#queue = [];
    this.onclose?.({});
  }

  #schedule(delay: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      // Only preempt a waiting read. A POST carrying commands must finish first.
      if (this.#idle) this.#active?.abort();
      else if (this.#active) return;
      void this.#poll();
    }, delay);
  }

  #ping(): void {
    // A quiet long poll can outlast the WebSocket stale timer. This local
    // ping neither advances server time nor sends a pong that interrupts it.
    this.#heartbeat = setTimeout(() => {
      // Stop extending the stale deadline if a poll never returns.
      if (Date.now() - this.#lastResponse <= 60_000) {
        this.#localPing = true;
        this.onmessage?.({ data: '{"type":"ping"}' });
        this.#localPing = false;
      }
      if (!this.#closed) this.#ping();
    }, this.#interval);
  }

  async #poll(): Promise<void> {
    if (this.#closed) return;
    this.#active = new AbortController();
    const { signal } = this.#active;
    const headers = new Headers(this.#headers);
    const opening = !this.#id;
    if (this.#id) headers.set(POLL_ID, this.#id);
    const body = this.#queue.length ? this.#queue.join("\n") + "\n" : "";
    this.#queue = [];
    this.#idle = !opening && !body;
    const { fetch = globalThis.fetch, credentials = "same-origin", cooldown = 100 } = this.#options;
    try {
      const response = await fetch(this.#url.href, { method: "POST", headers, credentials, body, signal });
      if (signal.aborted) return;
      // The server has already ended this poll and flushed any queued frames into the response.
      this.#idle = false;
      if (response.status !== 200 && response.status !== 401) throw new Error("HTTP " + response.status);
      if (opening && response.status === 200) {
        const id = (response.headers.get(POLL_ID) ?? response.headers.get("X-Cabby-Poll-ID") ?? "").trim();
        if (!id || !POLL_ID_RE.test(id)) throw new Error("invalid poll id");
        this.#id = id;
        this.#url.searchParams.delete("sid");
        this.onopen?.({});
        if (this.#closed) return;
      }
      let disconnect = false;
      for await (const data of lines(response)) {
        if (signal.aborted) return;
        if (!data.trim()) continue;
        let frame;
        try {
          frame = JSON.parse(data);
        } catch {
          continue;
        }
        if (response.status === 401 && frame?.type !== "disconnect") continue;
        if (frame?.type === "welcome" && !this.#heartbeat) this.#ping();
        this.#lastResponse = Date.now();
        this.onmessage?.({ data });
        if (this.#closed) return;
        if (frame?.type === "disconnect") {
          disconnect = true;
          break;
        }
      }
      if (signal.aborted) return;
      this.#lastResponse = Date.now();
      if (response.status === 401 && opening && !disconnect) {
        this.onmessage?.({ data: '{"type":"disconnect","reason":"unauthorized","reconnect":false}' });
      }
      if (disconnect || response.status === 401) return this.close();
    } catch (error) {
      if (signal.aborted) return;
      this.onerror?.(error);
      return this.close();
    }
    this.#active = undefined;
    this.#idle = false;
    if (!this.#closed && !this.#timer) this.#schedule(this.#queue.length ? 0 : cooldown);
  }
}

// A response may split UTF-8 or a single frame across chunks, and may omit the final newline.
async function* lines(response: Response): AsyncGenerator<string> {
  if (!response.body) {
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES) throw new Error("poll response too large");
    for (const line of text.split("\n")) {
      if (line.length > MAX_LINE_BYTES) throw new Error("poll frame too large");
      yield line;
    }
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) throw new Error("poll response too large");
      const parts = (tail + decoder.decode(value, { stream: true })).split("\n");
      tail = parts.pop()!;
      if (tail.length > MAX_LINE_BYTES) throw new Error("poll frame too large");
      for (const part of parts) {
        if (part.length > MAX_LINE_BYTES) throw new Error("poll frame too large");
        yield part;
      }
    }
    const last = tail + decoder.decode();
    if (last.length > MAX_LINE_BYTES) throw new Error("poll frame too large");
    yield last;
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
