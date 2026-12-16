import { backoff } from "./backoff.ts";
import { Emitter } from "./emitter.ts";

export type SubscriptionState = "pending" | "subscribed" | "rejected" | "closed";

/** Where a message sits in its stream; empty when the server keeps no history for it. */
export interface MessageMeta {
  stream?: string;
  epoch?: string;
  offset?: number;
}

export interface SubscribeEvent {
  /** True when the server kept the subscription across a reconnect. */
  restored: boolean;
}

export interface HistoryEvent {
  /** False when the server could not send the missed messages (no history, or it expired). */
  ok: boolean;
  /**
   * Set when the request was the first one, for the messages since the `since` the subscription
   * was created with; absent for the requests made after a reconnect.
   */
  initial?: true;
}

export interface SubscriptionOptions {
  /**
   * A server time in unix seconds (whole seconds): the first subscribe asks for the messages
   * published to the subscription's streams since then. Used only when the subscription is
   * created; an existing one is returned as it is.
   */
  since?: number;
}

export interface PresenceEvent {
  type: "join" | "leave";
  id: string;
  info: unknown;
}

export interface PresenceInfo {
  total: number;
  records: { id: string; info: unknown }[];
}

export type SubscriptionEvents = {
  message: [data: unknown, meta: MessageMeta];
  subscribe: [SubscribeEvent];
  reject: [];
  presence: [PresenceEvent];
  history: [HistoryEvent];
};

/** @internal What a subscription needs from its client. */
export interface Link {
  send(frame: Record<string, unknown>): boolean;
  forget(subscription: Subscription): void;
  /** The server's clock in unix seconds, as estimated from its pings. */
  serverNow(): number;
  /** How long to wait for the answer to a history request, in ms. */
  historyTimeout: number;
  /** Whether the active codec supports presence commands. */
  supportsPresence(): boolean;
}

/**
 * A stream's highest delivered offset, the offsets delivered within LATE_WINDOW of it and, while
 * a history request waits for its answer, the runs of offsets below it never delivered.
 */
type Position = { epoch: string; offset: number; recent: Set<number>; gaps: Gap[] };
/** The first and last offsets of a run a stream has not delivered. */
type Gap = [first: number, last: number];
/** How far behind its stream's highest offset a message can arrive and still be told from a repeat. */
const LATE_WINDOW = 128;
/** How many gaps a stream keeps; past it the oldest is given up (its messages count as repeats). */
const MAX_GAPS = 128;
/**
 * The first and longest waits, in ms, before a subscribe the server has not answered is sent
 * again (each a random 50 to 100 % of it, see backoff). When the application fails to handle a
 * subscribe, the server answers nothing; each send is a call to that application, which may be
 * down, so the waits grow. A slow application does not answer either, and the server answers a
 * subscribe sent again meanwhile with an error it logs ("already subscribed"), so the first wait
 * is 1 to 2 s rather than the 500 ms of Rails' Action Cable client.
 */
const RESUBSCRIBE_MIN = 2000;
const RESUBSCRIBE_MAX = 30_000;
type Held = { data: unknown; meta: MessageMeta };
type Waiter = { resolve: () => void; reject: (error: Error) => void };
type InfoRequest = { resolve: (info: PresenceInfo) => void; reject: (error: Error) => void; timer: unknown };
type Frame = Record<string, any>;

export class Presence {
  readonly #sub: Subscription;

  /** @internal */
  constructor(sub: Subscription) {
    this.#sub = sub;
  }

  /** Joins the stream's presence as `id`; joined again after each reconnect until leave(). */
  join(id: string, info?: unknown): void {
    this.#sub.join(id, info);
  }

  leave(): void {
    this.#sub.leave();
  }

  /** The current presence of the stream. */
  info(options: { timeout?: number } = {}): Promise<PresenceInfo> {
    return this.#sub.presenceInfo(options.timeout ?? 5000);
  }
}

export class Subscription extends Emitter<SubscriptionEvents> {
  readonly identifier: string;
  readonly presence: Presence;

  readonly #link: Link;
  #current: SubscriptionState = "pending";
  #positions = new Map<string, Position>();
  /** The server time (unix seconds) up to which this subscription has every message. */
  #syncedAt: number | undefined;
  /** Messages held while a history request is answered; undefined when none is. */
  #held: Held[] | undefined;
  #historyTimer: unknown;
  /** Sends the subscribe again until the server answers it. */
  #resubscribeTimer: unknown;
  /** How many times the subscribe was sent on this connection. */
  #sends = 0;
  /** The history request waiting for its answer; asked again as it is until one comes. */
  #asked: Frame | undefined;
  /** True until the request for the messages since the creation's `since` has an answer. */
  #initial: boolean;
  #joined: { id: string; info: unknown } | undefined;
  /** True when every subscribe sent on this connection carried the presence: no join is needed. */
  #joinSent = false;
  #waiters: Waiter[] = [];
  #infoRequests: InfoRequest[] = [];

  /** @internal */
  constructor(identifier: string, link: Link, since?: number) {
    super();
    this.identifier = identifier;
    this.#link = link;
    this.presence = new Presence(this);
    this.#syncedAt = since;
    this.#initial = since !== undefined;
  }

  get state(): SubscriptionState {
    return this.#current;
  }

  /**
   * The server time, in unix seconds, up to which this subscription has delivered every message
   * from its start (or its `since`); undefined until it is confirmed, unless created with `since`.
   */
  get syncedAt(): number | undefined {
    return this.#syncedAt;
  }

  /** Resolves once the server confirms the subscription; rejects if it refuses it. */
  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.#current === "subscribed") resolve();
      else if (this.#current === "pending") this.#waiters.push({ resolve, reject });
      else reject(this.#endError());
    });
  }

  /** Calls an action of the channel. False when not subscribed (nothing is sent). */
  perform(action: string, data: Record<string, unknown> = {}): boolean {
    return this.#sendWhenSubscribed({
      command: "message",
      identifier: this.identifier,
      data: JSON.stringify({ ...data, action }),
    });
  }

  /** Sends data to the other clients of the stream, through the server. */
  whisper(data: unknown): boolean {
    return this.#sendWhenSubscribed({ command: "whisper", identifier: this.identifier, data });
  }

  unsubscribe(): void {
    if (this.#current === "closed") return;
    const wasRejected = this.#current === "rejected";
    this.#current = "closed";
    this.#stopResubscribing();
    this.#link.forget(this);
    if (!wasRejected) this.#link.send({ command: "unsubscribe", identifier: this.identifier });
    this.#unhold();
    this.#settle(this.#endError());
    this.#failInfo("unsubscribed");
  }

  // --- used by Presence ---

  /** @internal */
  join(id: string, info: unknown): void {
    if (!this.#link.supportsPresence()) throw new Error("presence is not supported by the current codec");
    this.#joined = { id, info };
    this.#sendWhenSubscribed(this.#joinFrame());
  }

  /** @internal */
  leave(): void {
    if (!this.#link.supportsPresence()) throw new Error("presence is not supported by the current codec");
    this.#joined = undefined;
    this.#sendWhenSubscribed({ command: "leave", identifier: this.identifier });
  }

  /** @internal */
  presenceInfo(timeout: number): Promise<PresenceInfo> {
    if (!this.#link.supportsPresence()) {
      return Promise.reject(new Error("presence info: not supported by the current codec"));
    }
    return new Promise((resolve, reject) => {
      if (!this.#sendWhenSubscribed({ command: "presence", identifier: this.identifier })) {
        reject(new Error("presence info: not subscribed"));
        return;
      }
      const request: InfoRequest = { resolve, reject, timer: undefined };
      request.timer = setTimeout(() => {
        this.#infoRequests = this.#infoRequests.filter((r) => r !== request);
        reject(new Error("presence info: timed out"));
      }, timeout);
      this.#infoRequests.push(request);
    });
  }

  // --- used by the client ---

  /** @internal Sends the subscription on a new connection, or picks up a restored one. */
  resume(restored: boolean): void {
    if (!restored) {
      this.#sends = 0;
      this.#subscribe();
      return;
    }
    const missed = this.#syncedAt !== undefined;
    if (missed) this.#hold();
    this.#confirmed(true);
    if (missed) this.#link.send({ command: "history", identifier: this.identifier, history: this.#historyRequest() });
    if (this.#joined) this.#link.send(this.#joinFrame());
  }

  /** @internal */
  disconnected(): void {
    if (this.#current === "subscribed") this.#current = "pending";
    this.#stopResubscribing();
    this.#joinSent = false;
    this.#release(true);
    this.#failInfo("disconnected");
  }

  /** @internal A ping from the server: everything up to its time has arrived. */
  synced(serverSeconds: number): void {
    if (this.#current === "subscribed" && !this.#asked) this.#syncedAt = serverSeconds;
  }

  /** @internal */
  handle(frame: Frame): void {
    if (this.#current === "closed" || this.#current === "rejected") return;
    switch (frame.type) {
      case "confirm_subscription":
        // A subscribe sent again can cross the answer to the one before it: once is enough.
        if (this.#current === "subscribed") return;
        this.#stopResubscribing();
        // A history request went with the subscribe: its answer follows; hold what comes first.
        if (this.#asked) this.#hold();
        this.#confirmed(false);
        if (this.#joined && !this.#joinSent) this.#link.send(this.#joinFrame());
        this.#joinSent = false;
        return;
      case "reject_subscription":
        this.#current = "rejected";
        this.#stopResubscribing();
        this.#unhold();
        this.#link.forget(this);
        this.#settle(this.#endError());
        this.emit("reject");
        return;
      case "confirm_history":
      case "reject_history": {
        if (!this.#asked) return; // none asked
        const waiting = this.#held !== undefined; // else the timeout has reported it
        this.#release(true);
        this.#syncedAt = this.#link.serverNow();
        this.#asked = undefined;
        for (const position of this.#positions.values()) position.gaps = [];
        if (waiting) this.#reportHistory(frame.type === "confirm_history");
        this.#initial = false;
        return;
      }
      case "presence":
        this.#presenceFrame(frame.message ?? {});
        return;
      case undefined:
        if ("message" in frame) this.#receive(frame.message, metaOf(frame));
    }
  }

  // --- internals ---

  /** Sends the subscribe, and sends it again after a growing wait until the server answers. */
  #subscribe(): void {
    this.#stopResubscribing();
    this.#link.send(this.#subscribeFrame());
    const wait = backoff(this.#sends++, RESUBSCRIBE_MIN, RESUBSCRIBE_MAX);
    this.#resubscribeTimer = setTimeout(() => this.#subscribe(), wait);
  }

  #stopResubscribing(): void {
    clearTimeout(this.#resubscribeTimer as number);
  }

  #confirmed(restored: boolean): void {
    this.#current = "subscribed";
    if (!this.#held) this.#syncedAt = this.#link.serverNow();
    this.#settle();
    this.emit("subscribe", { restored });
  }

  #receive(data: unknown, meta: MessageMeta): void {
    if (this.#held) this.#held.push({ data, meta });
    else this.#deliver(data, meta);
  }

  #deliver(data: unknown, meta: MessageMeta): void {
    const { stream, epoch = "", offset = 0 } = meta;
    if (stream !== undefined && !this.#advance(stream, epoch, offset)) return;
    this.emit("message", data, meta);
  }

  /**
   * Notes a message's place in its stream; false when the message was delivered before. A
   * message can arrive after a later one of its stream (two broadcasts handled at once): it is
   * new unless its offset is among those delivered lately, or too far behind to tell. While a
   * history request waits for its answer, the offsets skipped over are kept as gaps, so that the
   * answer's messages in them are new however far behind they are.
   */
  #advance(stream: string, epoch: string, offset: number): boolean {
    const seen = this.#positions.get(stream);
    if (!seen || seen.epoch !== epoch) {
      const gaps: Gap[] = this.#asked ? [[-Infinity, offset - 1]] : [];
      this.#positions.set(stream, { epoch, offset, recent: new Set([offset]), gaps });
      return true;
    }
    const { gaps } = seen;
    const i = gaps.findIndex(([first, last]) => first <= offset && offset <= last);
    if (i >= 0) {
      const [first, last] = gaps[i]!;
      const split: Gap[] = [[first, offset - 1], [offset + 1, last]];
      gaps.splice(i, 1, ...split.filter(([from, to]) => from <= to));
    } else if (offset <= seen.offset - LATE_WINDOW || seen.recent.has(offset)) {
      return false;
    } else if (this.#asked && offset > seen.offset + 1) {
      gaps.push([seen.offset + 1, offset - 1]);
    }
    if (gaps.length > MAX_GAPS) gaps.shift();
    seen.recent.add(offset);
    seen.offset = Math.max(seen.offset, offset);
    if (seen.recent.size > 2 * LATE_WINDOW) {
      for (const old of seen.recent) if (old <= seen.offset - LATE_WINDOW) seen.recent.delete(old);
    }
    return true;
  }

  #hold(): void {
    this.#unhold();
    this.#held = [];
    this.#historyTimer = setTimeout(() => {
      // No answer: deliver what arrived, as it arrived; the next reconnect asks the same again.
      this.#release(false);
      this.#reportHistory(false);
    }, this.#link.historyTimeout);
  }

  #reportHistory(ok: boolean): void {
    this.emit("history", this.#initial ? { ok, initial: true } : { ok });
  }

  /** Forgets the held messages and the wait for the history answer. */
  #unhold(): void {
    clearTimeout(this.#historyTimer as number);
    this.#held = undefined;
  }

  /**
   * Delivers the held messages. `sorted`: each stream's in offset order, in the places they
   * arrived in (a complete history answer); otherwise in arrival order.
   */
  #release(sorted: boolean): void {
    const held = this.#held;
    this.#unhold();
    if (!held) return;
    if (sorted) sortByStream(held);
    for (const { data, meta } of held) this.#deliver(data, meta);
  }

  #presenceFrame(message: Frame): void {
    if (message.type === "join" || message.type === "leave") {
      this.emit("presence", { type: message.type, id: String(message.id ?? ""), info: message.info });
      return;
    }
    const request = this.#infoRequests.shift();
    if (!request) return;
    clearTimeout(request.timer as number);
    if (message.type === "info") {
      const records = Array.isArray(message.records) ? message.records : [];
      request.resolve({
        total: Number(message.total ?? 0),
        records: records.map((r: Frame) => ({ id: String(r.id ?? ""), info: r.info })),
      });
    } else {
      request.reject(new Error("presence error"));
    }
  }

  #subscribeFrame(): Frame {
    const frame: Frame = { command: "subscribe", identifier: this.identifier };
    if (this.#syncedAt !== undefined) frame.history = this.#historyRequest();
    if (this.#joined) frame.presence = this.#presence();
    // The server may confirm any of the sends: the presence went with it only if it went with all.
    this.#joinSent = !!this.#joined && (this.#sends === 0 || this.#joinSent);
    return frame;
  }

  #historyRequest(): Frame {
    if (this.#asked) return this.#asked;
    const request: Frame = (this.#asked = { since: this.#syncedAt });
    const streams = [...this.#positions].map(([stream, { epoch, offset }]) => [stream, { epoch, offset }]);
    if (streams.length) request.streams = Object.fromEntries(streams);
    return request;
  }

  #presence(): Frame {
    const { id, info } = this.#joined!;
    return info === undefined ? { id } : { id, info };
  }

  #joinFrame(): Frame {
    return { command: "join", identifier: this.identifier, presence: this.#presence() };
  }

  #sendWhenSubscribed(frame: Frame): boolean {
    return this.#current === "subscribed" && this.#link.send(frame);
  }

  #endError(): Error {
    return new Error(this.#current === "rejected" ? "subscription rejected" : "unsubscribed");
  }

  #settle(error?: Error): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) {
      if (error) w.reject(error);
      else w.resolve();
    }
  }

  #failInfo(reason: string): void {
    const requests = this.#infoRequests;
    this.#infoRequests = [];
    for (const r of requests) {
      clearTimeout(r.timer as number);
      r.reject(new Error(`presence info: ${reason}`));
    }
  }
}

function metaOf(frame: Frame): MessageMeta {
  if (typeof frame.stream_id !== "string" || !frame.stream_id) return {};
  return { stream: frame.stream_id, epoch: String(frame.epoch ?? ""), offset: Number(frame.offset ?? 0) };
}

/** Puts each stream's messages in offset order, in the places that stream's messages arrived in. */
function sortByStream(held: Held[]): void {
  const slots = new Map<string, number[]>();
  held.forEach(({ meta }, i) => {
    if (meta.stream !== undefined) slots.set(meta.stream, [...(slots.get(meta.stream) ?? []), i]);
  });
  for (const indexes of slots.values()) {
    const sorted = indexes.map((i) => held[i]!).sort((a, b) => (a.meta.offset ?? 0) - (b.meta.offset ?? 0));
    indexes.forEach((slot, k) => (held[slot] = sorted[k]!));
  }
}
