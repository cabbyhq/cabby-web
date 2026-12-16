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

/** Opens a fresh HTTP polling session for each connection attempt. */
export function longPolling(endpoint: string, options: LongPollingOptions = {}): TransportFactory {
  return ({ url, token, tokenParam, pingInterval }) => {
    const cable = new URL(url);
    cable.protocol = cable.protocol.replace(/^ws/, "http");
    const target = new URL(endpoint, cable);
    for (const [name, value] of cable.searchParams) target.searchParams.set(name, value);
    const headers = new Headers();
    const jwt = token ?? target.searchParams.get(tokenParam);
    if (jwt) {
      if (options.tokenHeader) {
        target.searchParams.delete(tokenParam);
        headers.set(options.tokenHeader, options.tokenHeader.toLowerCase() === "authorization" ? "Bearer " + jwt : jwt);
      } else target.searchParams.set(tokenParam, jwt);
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
    if (this.#id) headers.set(POLL_ID, this.#id);
    const body = this.#queue.join("\n");
    this.#queue = [];
    this.#idle = !!this.#id && !body;
    const { fetch = globalThis.fetch, credentials = "same-origin", cooldown = 100 } = this.#options;
    try {
      const response = await fetch(this.#url.href, { method: "POST", headers, credentials, body, signal });
      if (signal.aborted) return;
      if (response.status !== 200 && response.status !== 401) throw new Error("HTTP " + response.status);
      if (!this.#id && response.status === 200) {
        this.#id = response.headers.get(POLL_ID) || response.headers.get("X-Cabby-Poll-ID");
        if (!this.#id) throw new Error("missing poll id");
        this.onopen?.({});
        if (this.#closed) return;
      }
      if (response.status === 401) this.#idle = false;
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
      if (response.status === 401 && !disconnect) {
        this.onmessage?.({ data: '{"type":"disconnect","reason":"unauthorized","reconnect":false}' });
      }
      if (disconnect || response.status === 401) return this.close();
    } catch (error) {
      if (signal.aborted) return;
      if ((error as Error)?.name !== "AbortError") {
        this.onerror?.(error);
        return this.close();
      }
    }
    this.#active = undefined;
    this.#idle = false;
    if (!this.#closed && !this.#timer) this.#schedule(this.#queue.length ? 0 : cooldown);
  }
}

// A response may split UTF-8 or a single frame across chunks, and may omit the final newline.
async function* lines(response: Response): AsyncGenerator<string> {
  if (!response.body) {
    yield* (await response.text()).split("\n");
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const parts = (tail + decoder.decode(value, { stream: true })).split("\n");
      tail = parts.pop()!;
      yield* parts;
    }
    yield tail + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
