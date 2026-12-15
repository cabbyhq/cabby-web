import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { startTurboStreams, type TurboStreamsOptions } from "../../src/turbo.ts";
import { FakeSocket } from "./fake-socket.ts";
import { FakeElement, PAGE_URL, installPage } from "./fake-dom.ts";
import { testClient, useMockedTime } from "./timers.ts";

useMockedTime();

const id = (signedName: string, params: object = {}) =>
  JSON.stringify({ channel: "Turbo::StreamsChannel", signed_stream_name: signedName, ...params });
const sent = () => FakeSocket.last.takeSent().map((frame) => JSON.parse(frame));
const subscribe = (identifier: string) => ({ command: "subscribe", identifier });
const unsubscribe = (identifier: string) => ({ command: "unsubscribe", identifier });
const confirm = (identifier: string) => FakeSocket.last.receive({ type: "confirm_subscription", identifier });
const message = (identifier: string, data: unknown) => FakeSocket.last.receive({ identifier, message: data });

// A page with Turbo Streams on a connected client; Turbo itself is loaded afterwards, as in an app.
function started(t: TestContext, options?: TurboStreamsOptions) {
  t.mock.method(Math, "random", () => 0.5);
  const page = installPage();
  const client = testClient({ reconnect: { minDelay: 100 } });
  startTurboStreams(client, options);
  const turbo = page.loadTurbo();
  FakeSocket.last.welcome("sid-1");
  return { page, client, turbo };
}

test("an element subscribes with its channel, signed stream name and data-* params in snake_case", (t) => {
  const { page } = started(t);
  page.add(page.source("abc--1", { data: { roomId: "7", fooBAR: "x" } }));
  assert.deepEqual(sent(), [subscribe(id("abc--1", { room_id: "7", foo_bar: "x" }))]);
  page.add(page.source("abc--2", { channel: "RoomChannel" }));
  assert.deepEqual(sent(), [subscribe('{"channel":"RoomChannel","signed_stream_name":"abc--2"}')]);
});

test("each message is dispatched on the element as a MessageEvent, through Turbo", (t) => {
  const { page, turbo } = started(t, { closeDelay: 0 }); // no close timer left when the test ends
  const el = page.add(page.source("room"));
  confirm(id("room"));
  message(id("room"), "<turbo-stream>1</turbo-stream>");
  assert.deepEqual(turbo.from(el), ["<turbo-stream>1</turbo-stream>"]);
  assert.ok(turbo.sources.has(el), "the element is a Turbo stream source");
  page.remove(el);
  assert.ok(!turbo.sources.has(el), "a removed element is no longer one");
});

test("elements already in the page subscribe before Turbo is loaded, and get messages once it is", () => {
  const page = installPage();
  const client = testClient();
  startTurboStreams(client);
  const el = page.add(page.source("room"));
  const turbo = page.loadTurbo();
  FakeSocket.last.welcome();
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  confirm(id("room"));
  message(id("room"), "first");
  assert.deepEqual(turbo.from(el), ["first"]);
});

test("a message without Turbo loaded is reported in a clear error", (t) => {
  const page = installPage();
  startTurboStreams(testClient());
  page.add(page.source("room"));
  FakeSocket.last.welcome();
  confirm(id("room"));
  message(id("room"), "lost");
  assert.throws(() => t.mock.timers.tick(0), /Turbo is not loaded \(window\.Turbo\): import @hotwired\/turbo-rails/);
});

test("connected is set while the subscription is confirmed, and comes back after a reconnect", (t) => {
  const { page } = started(t);
  const el = page.add(page.source("room"));
  assert.equal(el.hasAttribute("connected"), false, "not before the confirmation");
  confirm(id("room"));
  assert.equal(el.hasAttribute("connected"), true);

  FakeSocket.last.drop();
  assert.equal(el.hasAttribute("connected"), false, "off while the connection is down");
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-2");
  assert.equal(el.hasAttribute("connected"), false, "off until the subscription is confirmed again");
  confirm(id("room"));
  assert.equal(el.hasAttribute("connected"), true);

  FakeSocket.last.drop();
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-3", { restored: true, restored_ids: [id("room")] });
  assert.equal(el.hasAttribute("connected"), true, "back at once when the session is restored");
});

test("a refused subscription leaves its element without connected, and the others work", (t) => {
  const { page, turbo } = started(t);
  const bad = page.add(page.source("bad--sig"));
  const good = page.add(page.source("room"));
  FakeSocket.last.receive({ type: "reject_subscription", identifier: id("bad--sig") });
  confirm(id("room"));
  message(id("room"), "hi");
  assert.equal(bad.hasAttribute("connected"), false);
  assert.equal(good.hasAttribute("connected"), true);
  assert.deepEqual(turbo.from(good), ["hi"]);
  page.remove(bad);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [subscribe(id("bad--sig")), subscribe(id("room"))], "nothing to unsubscribe");
  page.add(page.source("bad--sig"));
  assert.deepEqual(sent(), [subscribe(id("bad--sig"))], "a new element tries again");
});

test("two elements on one stream share its subscription; each gets each message", (t) => {
  const { page, turbo } = started(t);
  const a = page.add(page.source("room"));
  const b = page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  confirm(id("room"));
  assert.ok(a.hasAttribute("connected") && b.hasAttribute("connected"));
  message(id("room"), "1");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], ["1"]]);

  page.remove(a);
  assert.equal(a.hasAttribute("connected"), false);
  message(id("room"), "2");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], ["1", "2"]], "a removed element stops receiving at once");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "the stream stays open for the other element");

  page.remove(b);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("room"))], "closed when its last element has gone");
});

test("an element removed while a message is handed out does not get it", (t) => {
  const { page, turbo } = started(t);
  const a = page.add(page.source("room"));
  const b = page.add(page.source("room"));
  confirm(id("room"));
  a.addEventListener("message", () => page.remove(b));
  message(id("room"), "1");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], []]);
});

test("a subscription without elements is closed after 300 ms, and kept by an element that comes back", (t) => {
  const { page, turbo } = started(t);
  page.remove(page.add(page.source("room")));
  confirm(id("room"));
  sent();
  t.mock.timers.tick(299);
  const next = page.add(page.source("room"));
  assert.equal(next.hasAttribute("connected"), true, "connected at once: the subscription is confirmed");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "no unsubscribe, no second subscribe");
  message(id("room"), "still here");
  assert.deepEqual(turbo.from(next), ["still here"]);

  page.remove(next);
  t.mock.timers.tick(299);
  assert.deepEqual(sent(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent(), [unsubscribe(id("room"))]);
  page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))], "after the close, a new subscription");
});

test("closeDelay sets the wait; 0 or false closes at once", (t) => {
  for (const [closeDelay, wait] of [
    [1000, 1000],
    [0, 0],
    [false, 0],
  ] as const) {
    FakeSocket.reset();
    const { page } = started(t, { closeDelay });
    const el = page.add(page.source("room"));
    confirm(id("room"));
    page.remove(el);
    assert.deepEqual(sent().slice(1), wait ? [] : [unsubscribe(id("room"))], `closeDelay: ${closeDelay}`);
    if (!wait) continue;
    t.mock.timers.tick(wait - 1);
    assert.deepEqual(sent(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(sent(), [unsubscribe(id("room"))]);
  }
});

test("elements in a Turbo preview do not subscribe, and a subscription waits for the page the preview stands for", (t) => {
  const { page, turbo } = started(t);
  const old = page.add(page.source("room"));
  confirm(id("room"));
  sent();

  // A visit: the preview replaces the page, and is shown longer than the close delay.
  page.preview(true);
  page.remove(old);
  const shown = page.add(page.source("room"));
  page.add(page.source("other"));
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "neither subscribed nor closed while the preview is shown");
  assert.equal(shown.hasAttribute("connected"), false);

  // The fresh page replaces the preview.
  page.preview(false);
  page.remove(shown);
  const fresh = page.add(page.source("room"));
  assert.equal(fresh.hasAttribute("connected"), true);
  message(id("room"), "fresh");
  assert.deepEqual([turbo.from(shown), turbo.from(fresh)], [[], ["fresh"]]);
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), []);
});

test("a subscription the next page does not have closes once the preview has ended", (t) => {
  const { page } = started(t);
  const old = page.add(page.source("room"));
  confirm(id("room"));
  sent();
  page.preview(true);
  page.remove(old);
  t.mock.timers.tick(900);
  page.preview(false);
  assert.deepEqual(sent(), []);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("room"))]);
});

test("a change of signed-stream-name or channel subscribes again", (t) => {
  const { page, turbo } = started(t, { closeDelay: false });
  const el = page.add(page.source("one"));
  confirm(id("one"));
  sent();

  el.setAttribute("signed-stream-name", "one");
  assert.deepEqual(sent(), [], "the same value changes nothing");

  el.setAttribute("signed-stream-name", "two");
  assert.deepEqual(sent(), [subscribe(id("two")), unsubscribe(id("one"))]);
  assert.equal(el.hasAttribute("connected"), false, "not connected until the new subscription is");
  message(id("one"), "old");
  confirm(id("two"));
  message(id("two"), "new");
  assert.equal(el.hasAttribute("connected"), true);
  assert.deepEqual(turbo.from(el), ["new"]);

  el.setAttribute("channel", "RoomChannel");
  const room = '{"channel":"RoomChannel","signed_stream_name":"two"}';
  assert.deepEqual(sent(), [subscribe(room), unsubscribe(id("two"))]);
});

test("attributes set before the element is in the page do not subscribe it", (t) => {
  const { page } = started(t);
  const el = page.source("room");
  el.setAttribute("signed-stream-name", "other");
  assert.deepEqual(sent(), []);
  page.add(el);
  assert.deepEqual(sent(), [subscribe(id("other"))]);
  page.remove(el);
  el.setAttribute("signed-stream-name", "third");
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("other"))], "nor once it has left");
});

test("Turbo's requests carry the session id as X-Socket-ID, read at each request", (t) => {
  const { page } = started(t);
  assert.deepEqual(page.turboRequest({ Accept: "text/html" }), { Accept: "text/html", "X-Socket-ID": "sid-1" });
  FakeSocket.last.drop();
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-2--restore-token");
  assert.deepEqual(page.turboRequest(), { "X-Socket-ID": "sid-2" });
});

test("no session id header while the client has no session id", () => {
  const page = installPage();
  startTurboStreams(testClient());
  assert.deepEqual(page.turboRequest(), {});
});

test("the session id goes only with requests to the page's own origin", (t) => {
  const { page } = started(t);
  const to = (url: URL | string) => page.turboRequest({}, { url });
  const header = { "X-Socket-ID": "sid-1" };
  assert.deepEqual(to(new URL("https://app.test/rooms/2/messages")), header, "the page's origin");
  assert.deepEqual(to("https://app.test/rooms/2"), header, "the page's origin, as a string (Turbo 7.0)");
  assert.deepEqual(to("/rooms/2/messages?page=2"), header, "a relative URL is the page's origin");
  for (const other of [
    "https://other.test/rooms/2",
    "https://cdn.app.test/frame",
    "http://app.test/rooms/2",
    "https://app.test:8443/rooms/2",
    "//other.test/rooms/2",
  ]) {
    assert.deepEqual(to(new URL(other, PAGE_URL)), {}, `not to ${other}`);
    assert.deepEqual(to(other), {}, `not to ${other}, as a string`);
  }
});

test("no session id header for a request whose URL is missing or cannot be read", (t) => {
  const { page } = started(t);
  assert.deepEqual(page.turboRequest({}, {}), {}, "no url in the event");
  assert.deepEqual(page.turboRequest({}, { url: "http://[bad" }), {}, "a URL that does not parse");
});

test("sessionHeader names another header, or false sends none", (t) => {
  const { page } = started(t, { sessionHeader: "X-Cable-Session" });
  assert.deepEqual(page.turboRequest(), { "X-Cable-Session": "sid-1" });
  FakeSocket.reset();
  const off = started(t, { sessionHeader: false });
  assert.deepEqual(off.page.turboRequest(), {});
});

test("set up after turbo-rails defined the element: a clear error", () => {
  installPage();
  customElements.define("turbo-cable-stream-source", class extends FakeElement {} as any);
  const client = testClient({ autoConnect: false });
  assert.throws(
    () => startTurboStreams(client),
    (error: Error) =>
      error.message ===
      "startTurboStreams: <turbo-cable-stream-source> is already defined, most likely by @hotwired/turbo-rails; " +
        "call startTurboStreams() in a module imported before @hotwired/turbo-rails",
  );
});

test("set up twice: harmless with the same client, an error with another", (t) => {
  const { page, client } = started(t);
  startTurboStreams(client);
  assert.deepEqual(page.turboRequest(), { "X-Socket-ID": "sid-1" });
  page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  const other = testClient({ autoConnect: false });
  assert.throws(() => startTurboStreams(other), /Turbo Streams already run on another client/);
});

// --- since: the time the page shows the state of ---

const SINCE = 1_699_999_990;
const subscribeSince = (identifier: string, since = SINCE) => ({ command: "subscribe", identifier, history: { since } });
const history = (identifier: string, type = "confirm_history") => FakeSocket.last.receive({ type, identifier });
const offset = (identifier: string, data: string, offset: number) =>
  FakeSocket.last.receive({ identifier, message: data, stream_id: "room", epoch: "e1", offset });

test("an element with since asks for the messages since then; since is not a param", (t) => {
  const { page, turbo } = started(t);
  const el = page.add(page.source("room", { since: SINCE }));
  assert.deepEqual(sent(), [subscribeSince(id("room"))]);
  confirm(id("room"));
  offset(id("room"), "live", 2);
  offset(id("room"), "missed", 1);
  assert.deepEqual(turbo.from(el), [], "held until the answer");
  history(id("room"));
  assert.deepEqual(turbo.from(el), ["missed", "live"]);
});

test("a since that is not a number is not used", (t) => {
  const { page } = started(t);
  page.add(page.source("a", { since: "" }));
  page.add(page.source("b", { since: "soon" }));
  assert.deepEqual(sent(), [subscribe(id("a")), subscribe(id("b"))]);
});

test("a visit to a page with since replaces the subscription the last page left, and asks from the new since", (t) => {
  const { page, turbo } = started(t);
  const old = page.add(page.source("room", { since: SINCE - 60 }));
  confirm(id("room"));
  history(id("room"));
  sent();
  // Broadcast after the next page was rendered, before it replaced this one: the old page gets it.
  offset(id("room"), "between", 7);
  page.remove(old);
  const fresh = page.add(page.source("room", { since: SINCE }));
  assert.deepEqual(sent(), [unsubscribe(id("room")), subscribeSince(id("room"))]);
  assert.equal(fresh.hasAttribute("connected"), false, "connected once the new subscription is");
  confirm(id("room"));
  offset(id("room"), "between", 7);
  history(id("room"));
  assert.deepEqual([turbo.from(old), turbo.from(fresh)], [["between"], ["between"]], "the new page gets it too, once");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), []);
});

test("with closeDelay 0 the visit subscribes again from the new since", (t) => {
  const { page } = started(t, { closeDelay: 0 });
  page.remove(page.add(page.source("room")));
  sent();
  page.add(page.source("room", { since: SINCE }));
  assert.deepEqual(sent(), [subscribeSince(id("room"))]);
});

test("an element with since that joins a subscription other elements use keeps it", (t) => {
  const { page, turbo } = started(t);
  const a = page.add(page.source("room", { since: SINCE }));
  confirm(id("room"));
  history(id("room"));
  sent();
  const b = page.add(page.source("room", { since: SINCE + 5 }));
  assert.deepEqual(sent(), [], "no second subscribe, no history request");
  assert.equal(b.hasAttribute("connected"), true);
  offset(id("room"), "both", 1);
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["both"], ["both"]]);
});

test("an element moved in the page (a permanent element) keeps its subscription", (t) => {
  const { page } = started(t);
  const el = page.add(page.source("room", { since: SINCE }));
  confirm(id("room"));
  history(id("room"));
  sent();
  page.remove(el);
  page.add(el);
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "its since was used when it first subscribed");
  assert.equal(el.hasAttribute("connected"), true);
});

test("an element kept in place whose since changes (a morphing refresh) keeps its subscription", (t) => {
  const { page, turbo } = started(t);
  const el = page.add(page.source("room", { since: SINCE }));
  confirm(id("room"));
  history(id("room"));
  sent();
  el.setAttribute("since", String(SINCE + 5));
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "the new since is not asked for");
  offset(id("room"), "still", 1);
  assert.deepEqual(turbo.from(el), ["still"]);
});

test("a subscription replaced by a visit is not closed again by its timer", (t) => {
  const { page } = started(t);
  const old = page.add(page.source("room", { since: SINCE }));
  confirm(id("room"));
  history(id("room"));
  page.remove(old);
  sent();
  page.add(page.source("room", { since: SINCE + 5 }));
  confirm(id("room"));
  sent();
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "the timer of the subscription that was replaced does nothing");
});

test("elements of a preview with since do not subscribe", (t) => {
  const { page } = started(t);
  page.preview(true);
  page.add(page.source("room", { since: SINCE }));
  assert.deepEqual(sent(), []);
});

test("the elements report each history answer as a cabby:history event that bubbles", (t) => {
  const { page } = started(t);
  const a = page.add(page.source("room", { since: SINCE }));
  const b = page.add(page.source("room", { since: SINCE }));
  const events: [unknown, unknown, boolean][] = [];
  for (const el of [a, b]) {
    el.addEventListener("cabby:history", (e) => events.push([e.target, (e as CustomEvent).detail, e.bubbles]));
  }
  confirm(id("room"));
  history(id("room"), "reject_history");
  assert.deepEqual(events, [
    [a, { ok: false, initial: true }, true],
    [b, { ok: false, initial: true }, true],
  ]);

  events.length = 0;
  FakeSocket.last.drop();
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-2");
  confirm(id("room"));
  history(id("room"), "reject_history");
  assert.deepEqual(
    events.map(([, detail]) => detail),
    [{ ok: false }, { ok: false }],
    "after a reconnect: not initial",
  );
});

test("before Turbo caches the page, since is set to the time the page has every message up to", (t) => {
  const { page } = started(t);
  const el = page.add(page.source("room", { since: SINCE }));
  const plain = page.add(page.source("other"));
  page.beforeCache();
  assert.equal(el.getAttribute("since"), String(SINCE), "the answer has not come: unchanged");
  confirm(id("room"));
  confirm(id("other"));
  history(id("room"));
  FakeSocket.last.receive({ type: "ping", message: 1700000042 });
  page.beforeCache();
  assert.equal(el.getAttribute("since"), "1700000042");
  assert.equal(plain.hasAttribute("since"), false, "an element without since gets none");
  assert.deepEqual(
    sent().filter((frame) => frame.command !== "pong"),
    [subscribeSince(id("room")), subscribe(id("other"))],
    "and nothing subscribes again",
  );
});

test("a page restored from the cache asks from the time it was cached", (t) => {
  const { page } = started(t);
  const el = page.add(page.source("room", { since: SINCE }));
  confirm(id("room"));
  history(id("room"));
  FakeSocket.last.receive({ type: "ping", message: 1700000042 });
  page.beforeCache();
  const cached = el.getAttribute("since")!;
  page.remove(el);
  t.mock.timers.tick(1000);
  sent();
  // Turbo renders a copy of the cached page: new elements with the attributes it had.
  page.add(page.source("room", { since: cached }));
  assert.deepEqual(sent(), [subscribeSince(id("room"), 1700000042)]);
});
