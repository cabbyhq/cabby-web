import { backoff } from "./backoff.ts";
import { Emitter } from "./emitter.ts";
import { Subscription, type Link, type SubscriptionOptions } from "./subscription.ts";
import { TOKEN_PARAM } from "./token.ts";

export interface Codec {
  /** The WebSocket subprotocol offered to the server. */
  readonly protocol: string;
  /** Receive binary frames as ArrayBuffer where supported. */
  readonly binary?: boolean;
  /** Whether this codec supports presence commands (default true). */
  readonly presence?: boolean;
  encode(frame: Record<string, unknown>): string | Uint8Array;
  decode(data: string | ArrayBuffer | Uint8Array): Record<string, unknown> | undefined;
}

const JSON_CODEC: Codec = {
  protocol: "actioncable-v1-ext-json",
  encode: (frame) => JSON.stringify(frame),
  decode: (data) => JSON.parse(String(data)),
};
const TOKEN_PROTOCOL = "cabby-token.";

/** The parts of a WebSocket the client uses; browsers' and Node's WebSocket fit. */
export interface WebSocketLike {
  binaryType?: string;
  send(data: string | ArrayBufferView | ArrayBuffer | Blob): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
}

export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocketLike;

/** Opens a JSON transport. The resolved cable URL includes the session id on reconnect. */
export type TransportFactory = (options: {
  url: string;
  token?: string;
  tokenParam: string;
  sid?: string;
  pingInterval: number;
}) => WebSocketLike;

export interface ReconnectOptions {
  /** Delay before the first retry, in ms (default 500); it doubles on each failed attempt. */
  minDelay?: number;
  /** Longest delay between attempts, in ms (default 10000). */
  maxDelay?: number;
}

export interface ClientOptions {
  /** A JWT, or a function that returns one (called before each connection attempt). */
  token?: string | (() => string | Promise<string>);
  /**
   * Called when the server disconnects with token_expired; the token it gives is used from then
   * on (none: connect without one). tokenFromPage() reads it from the page's meta tags.
   */
  refreshToken?: () => string | undefined | Promise<string | undefined>;
  /**
   * The URL's query parameter that holds a token (default "jid", as the server's --jwt_param). Once
   * refreshToken has run, if the URL has it, the client sends the new token there, or leaves the
   * parameter out without one.
   */
  tokenParam?: string;
  /** The WebSocket implementation (default: the global WebSocket). */
  WebSocket?: WebSocketConstructor;
  /** WebSocket frame format (default extended JSON). */
  codec?: Codec;
  /** Open a JSON transport in place of WebSocket, e.g. longPolling("/lp"). */
  transport?: TransportFactory;
  /** Switch to this transport after WebSocket failures before welcome. */
  fallback?: TransportFactory;
  /** Consecutive failed WebSocket connections before switching (default 1). */
  fallbackAfter?: number;
  /** Retry delays, or false to stay disconnected after a drop. */
  reconnect?: ReconnectOptions | false;
  /** The server's ping interval in ms (default 3000, the server's --ping_interval). */
  pingInterval?: number;
  /** How many pings may go missing before the connection counts as dead (default 2). */
  missedPings?: number;
  /** How long a subscription waits for the answer to a history request, in ms (default 5000). */
  historyTimeout?: number;
  /** Connect right away (default true); otherwise call connect(). */
  autoConnect?: boolean;
}

export type ClientState = "idle" | "connecting" | "connected" | "closed";

export interface ConnectEvent {
  /** True when the server restored the previous session and its subscriptions. */
  restored: boolean;
  /** True for every connection after the first. */
  reconnected: boolean;
}

export interface DisconnectEvent {
  /** The server's reason, or "closed" (the socket closed), "stale" (missed pings) or "client" (close()). */
  reason: string;
  willReconnect: boolean;
}

export type ClientEvents = {
  connect: [ConnectEvent];
  disconnect: [DisconnectEvent];
};

type Frame = Record<string, any>;

export class Client extends Emitter<ClientEvents> {
  #url: string;
  readonly #options: ClientOptions;
  readonly #Socket?: WebSocketConstructor;
  #transport?: TransportFactory;
  #usingFallback = false;
  #wsEverWelcomed = false;
  #failures = 0;
  #codec: Codec = JSON_CODEC;
  readonly #subs = new Map<string, Subscription>();
  readonly #link: Link;

  #current: ClientState = "idle";
  #token: ClientOptions["token"];
  #refreshing = false;
  /** The last refresh gave no token: until a connection is welcomed, another token_expired is final. */
  #refreshGaveNone = false;
  /** The complete welcome sid, including any restore token, for the next connection. */
  #sid: string | undefined;
  #wasRestored = false;
  #everConnected = false;
  #stopped = true;
  #generation = 0;
  #attempts = 0;
  #ws: WebSocketLike | undefined;
  #opened = false;
  #welcomed = false;
  #serverDisconnect: { reason: string; reconnect: boolean } | undefined;
  #reconnectTimer: unknown;
  #staleTimer: unknown;
  /** The server's clock minus this one, in ms, from the last ping. */
  #clockOffset = 0;

  constructor(url: string, options: ClientOptions = {}) {
    super();
    this.#url = resolveUrl(url);
    this.#options = options;
    this.#token = options.token;
    const Socket = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!Socket && !options.transport && !options.fallback) {
      throw new Error("no WebSocket implementation: pass one as the WebSocket option");
    }
    this.#Socket = Socket;
    const wsCodec = options.transport || (!Socket && options.fallback) ? JSON_CODEC : (options.codec ?? JSON_CODEC);
    this.#codec = wsCodec;
    this.#link = {
      send: (frame) => this.#send(frame),
      forget: (sub) => {
        if (this.#subs.get(sub.identifier) === sub) this.#subs.delete(sub.identifier);
      },
      serverNow: () => Math.floor((Date.now() + this.#clockOffset) / 1000),
      historyTimeout: options.historyTimeout ?? 5000,
      supportsPresence: () => wsCodec.presence !== false,
    };
    if (options.autoConnect !== false) this.connect();
  }

  get state(): ClientState {
    return this.#current;
  }

  /** The session id for X-Socket-ID and exclude_socket, without the restore token. */
  get sessionId(): string | undefined {
    return bareSid(this.#sid);
  }

  /** Whether the last connection restored the previous session. */
  get restored(): boolean {
    return this.#wasRestored;
  }

  /** A public stream (the server runs with --public_streams or --public). */
  stream(name: string, options?: SubscriptionOptions): Subscription {
    return this.channel("$pubsub", { stream_name: name }, options);
  }

  /** A stream name signed by the application (Cabby.sign_stream in cabby-rails). */
  signedStream(signedName: string, options?: SubscriptionOptions): Subscription {
    return this.channel("$pubsub", { signed_stream_name: signedName }, options);
  }

  /** A Turbo signed stream name (the server runs with --turbo_streams). */
  turboStream(signedName: string, options?: SubscriptionOptions): Subscription {
    return this.channel("Turbo::StreamsChannel", { signed_stream_name: signedName }, options);
  }

  /**
   * A channel of the application, with its params. The same identifier gives the same
   * subscription; `options.since` applies only to a new one.
   */
  channel(name: string, params: Record<string, unknown> = {}, options: SubscriptionOptions = {}): Subscription {
    const rest: Record<string, unknown> = { ...params };
    delete rest.channel; // the name always wins, and stays the first key
    const identifier = JSON.stringify({ channel: name, ...rest });
    const existing = this.#subs.get(identifier);
    if (existing) return existing;
    const sub = new Subscription(identifier, this.#link, options.since);
    this.#subs.set(identifier, sub);
    if (this.#welcomed) sub.resume(false);
    return sub;
  }

  connect(): void {
    if (this.#current === "connecting" || this.#current === "connected") return;
    this.#stopped = false;
    this.#attempts = this.#failures = 0;
    this.#usingFallback = false;
    this.#wsEverWelcomed = false;
    this.#transport = this.#options.transport ?? (this.#Socket ? undefined : this.#options.fallback);
    this.#codec = this.#transport ? JSON_CODEC : (this.#options.codec ?? JSON_CODEC);
    // A refresh still owed (token_expired, then a stop or close()) is done first; so is one when
    // the last gave no token, since the server has no reason to answer token_expired without one.
    this.#refreshing ||= this.#refreshGaveNone;
    this.#refreshGaveNone = false;
    this.#open();
  }

  /** Closes the connection and stops reconnecting; connect() starts again. */
  close(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#generation++;
    clearTimeout(this.#reconnectTimer as number);
    const ws = this.#ws;
    if (ws) {
      this.#ended("client");
      try {
        ws.close();
      } catch {
        // already closed
      }
    } else {
      this.#current = "closed";
      this.emit("disconnect", { reason: "client", willReconnect: false });
    }
  }

  // --- connection ---

  #open(): void {
    this.#current = "connecting";
    const generation = ++this.#generation;
    const proceed = (token: string | undefined) => {
      if (generation !== this.#generation || this.#stopped) return;
      if (this.#refreshing) {
        this.#token = token;
        this.#refreshing = false;
        this.#refreshGaveNone = !token;
        this.#url = replaceParam(this.#url, this.#options.tokenParam ?? TOKEN_PARAM, token);
      }
      this.#dial(token);
    };
    const retry = () => {
      if (generation === this.#generation && !this.#stopped) this.#scheduleReconnect();
    };
    const source = this.#refreshing ? this.#options.refreshToken : this.#token;
    let token: string | undefined | Promise<string | undefined>;
    try {
      token = typeof source === "function" ? source() : source;
    } catch {
      return retry();
    }
    if (token && typeof (token as Promise<string>).then === "function") (token as Promise<string>).then(proceed, retry);
    else proceed(token as string | undefined);
  }

  #dial(token: string | undefined): void {
    const { tokenParam = TOKEN_PARAM, pingInterval = 3000, codec = JSON_CODEC } = this.#options;
    this.#codec = this.#transport ? JSON_CODEC : codec;
    let ws: WebSocketLike;
    try {
      const url = this.#sid ? withParam(this.#url, "sid", this.#sid) : this.#url;
      if (this.#transport) {
        ws = this.#transport({ url, token, tokenParam, sid: this.#sid, pingInterval });
      } else {
        const protocols = [codec.protocol];
        if (token) protocols.push(TOKEN_PROTOCOL + token);
        ws = new this.#Socket!(url, protocols);
        if (codec.binary && "binaryType" in ws) {
          try {
            ws.binaryType = "arraybuffer";
          } catch {
            // Read-only binaryType: handle Blob events below.
          }
        }
      }
    } catch {
      if (!this.#transport && !this.#options.fallback) return this.#scheduleReconnect();
      return this.#ended("closed");
    }
    // A blocked upgrade or HTTP handshake may never fire open or close.
    if (this.#options.fallback || this.#transport) this.#alive();
    this.#ws = ws;
    this.#opened = false;
    this.#welcomed = false;
    this.#serverDisconnect = undefined;
    ws.onopen = () => {
      if (ws !== this.#ws) return;
      this.#opened = true;
      this.#alive();
    };
    // A socket without binaryType can yield Blobs. Keep later frames and close
    // behind any asynchronous conversion, including a final disconnect frame.
    let pending: Promise<void> | undefined;
    ws.onmessage = ({ data }) => {
      if (ws !== this.#ws) return;
      const blob = this.#codec.binary && typeof Blob !== "undefined" && data instanceof Blob;
      if (!pending && !blob) return this.#receive(data);
      const next = (pending ?? Promise.resolve()).then(async () => {
        const raw = blob ? await data.arrayBuffer() : data;
        if (ws === this.#ws) this.#receive(raw);
      }).catch(() => {});
      pending = next;
      void next.then(() => {
        if (next === pending) pending = undefined;
      });
    };
    ws.onclose = () => {
      const end = () => {
        if (ws === this.#ws) this.#ended(this.#serverDisconnect?.reason ?? "closed");
      };
      if (pending) void pending.then(end);
      else end();
    };
    ws.onerror = () => {
      // a close event follows
    };
  }

  /** Something arrived: the connection is alive for another few ping intervals. */
  #alive(): void {
    clearTimeout(this.#staleTimer as number);
    const interval = this.#options.pingInterval ?? 3000;
    const timer = setTimeout(() => this.#stale(), interval * ((this.#options.missedPings ?? 2) + 1));
    (timer as { unref?: () => void }).unref?.();
    this.#staleTimer = timer;
  }

  #stale(): void {
    const ws = this.#ws;
    if (!ws) return;
    this.#ended("stale");
    try {
      ws.close();
    } catch {
      // nothing to close
    }
  }

  #ended(reason: string): void {
    const ws = this.#ws;
    if (ws) ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    const wasOpen = this.#opened;
    const wasWelcomed = this.#welcomed;
    const server = this.#serverDisconnect;
    this.#serverDisconnect = undefined;
    const failed = !wasWelcomed && !server && !this.#stopped && !this.#transport;
    this.#ws = undefined;
    this.#opened = this.#welcomed = false;
    clearTimeout(this.#staleTimer as number);
    for (const sub of [...this.#subs.values()]) sub.disconnected();

    const { fallback, fallbackAfter = 1 } = this.#options;
    const needed = this.#wsEverWelcomed ? Math.max(fallbackAfter, 2) : fallbackAfter;
    if (failed && fallback && ++this.#failures >= needed) {
      this.#transport = fallback;
      this.#usingFallback = true;
      this.#open();
      return;
    }
    if (this.#usingFallback && !wasWelcomed && !server && !this.#stopped) {
      this.#transport = undefined;
      this.#usingFallback = false;
      this.#failures = 0;
    }

    let willReconnect = !this.#stopped && this.#options.reconnect !== false;
    if (server) this.#failures = 0;
    if (server && !server.reconnect) {
      // An expired token is worth another attempt when the client can get a new one: not when
      // the last refresh gave none, so the client presented no token of its own.
      const expired = server.reason === "token_expired";
      this.#refreshing = expired && !!this.#options.refreshToken && !this.#refreshGaveNone;
      willReconnect &&= expired && (this.#refreshing || typeof this.#token === "function");
    }
    if (willReconnect) this.#scheduleReconnect();
    else {
      this.#stopped = true;
      this.#current = "closed";
    }
    if (wasOpen || !willReconnect) this.emit("disconnect", { reason, willReconnect });
  }

  #scheduleReconnect(): void {
    this.#current = "connecting";
    const { minDelay = 500, maxDelay = 10_000 } = this.#options.reconnect || {};
    this.#reconnectTimer = setTimeout(() => this.#open(), backoff(this.#attempts++, minDelay, maxDelay));
  }

  // --- frames ---

  #receive(raw: string | ArrayBuffer | Uint8Array): void {
    let frame: Frame | undefined;
    try {
      frame = this.#codec.decode(raw);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    this.#alive();
    switch (frame.type) {
      case "welcome":
        return this.#welcome(frame);
      case "ping":
        this.#pinged(frame.message);
        this.#send({ command: "pong" });
        return;
      case "disconnect":
        if (frame.reason === "session_moved") {
          // Another connection now owns this session. Start fresh even if the original URL had a sid.
          this.#sid = undefined;
          this.#url = replaceParam(this.#url, "sid", undefined);
        }
        this.#serverDisconnect = { reason: String(frame.reason ?? ""), reconnect: frame.reconnect === true };
        return;
      default:
        if (typeof frame.identifier === "string") this.#subs.get(frame.identifier)?.handle(frame);
    }
  }

  #welcome(frame: Frame): void {
    this.#welcomed = true;
    if (!this.#transport) this.#wsEverWelcomed = true;
    this.#failures = 0;
    this.#attempts = 0;
    this.#refreshGaveNone = false;
    this.#sid = typeof frame.sid === "string" && frame.sid ? frame.sid : undefined;
    this.#wasRestored = frame.restored === true;
    this.#current = "connected";
    const reconnected = this.#everConnected;
    this.#everConnected = true;

    const restored = new Set<string>();
    if (this.#wasRestored && Array.isArray(frame.restored_ids)) {
      for (const id of frame.restored_ids) {
        if (typeof id !== "string") continue;
        const sub = this.#subs.get(id);
        if (sub) {
          restored.add(id);
          sub.resume(true);
        } else {
          this.#send({ command: "unsubscribe", identifier: id });
        }
      }
    }
    for (const sub of [...this.#subs.values()]) {
      if (!restored.has(sub.identifier)) sub.resume(false);
    }
    this.emit("connect", { restored: this.#wasRestored, reconnected });
  }

  #pinged(message: unknown): void {
    if (typeof message !== "number") return;
    const ms = message > 1e11 ? message : message * 1000; // seconds unless the URL asked for ms
    this.#clockOffset = ms - Date.now();
    const seconds = Math.floor(ms / 1000);
    for (const sub of this.#subs.values()) sub.synced(seconds);
  }

  #send(frame: Record<string, unknown>): boolean {
    if (!this.#ws || (!this.#welcomed && frame.command !== "pong")) return false;
    try {
      this.#ws.send(this.#codec.encode(frame));
      return true;
    } catch {
      return false;
    }
  }
}

/** Creates a client and connects it (unless autoConnect is false). */
export function createClient(url: string, options?: ClientOptions): Client {
  return new Client(url, options);
}

function resolveUrl(url: string): string {
  if (/^wss?:\/\//i.test(url)) return url;
  const base = (globalThis as { location?: { href: string } }).location?.href;
  const resolved = new URL(url, base);
  resolved.protocol = resolved.protocol.replace(/^http/, "ws");
  return resolved.toString();
}

function bareSid(sid: string | undefined): string | undefined {
  if (!sid) return undefined;
  const last = sid.lastIndexOf("--");
  if (last < 0) return sid;
  const head = sid.slice(0, last);
  const first = head.indexOf("--");
  const bare = first < 0 ? head : head.slice(0, first);
  return bare || undefined;
}

function withParam(url: string, name: string, value: string): string {
  const u = new URL(url);
  u.searchParams.set(name, value);
  return u.toString();
}

/** Replaces or removes a query parameter only when the URL already has it. */
function replaceParam(url: string, name: string, value: string | undefined): string {
  const u = new URL(url);
  if (!u.searchParams.has(name)) return url;
  if (value) u.searchParams.set(name, value);
  else u.searchParams.delete(name);
  return u.toString();
}
