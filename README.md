# @cabby/web

The browser client for [Cabby](https://github.com/cabbyhq/cabby), the real-time server. No
dependencies, about 4.5 KB minified and gzipped. Missed messages come back after a short
disconnect, and a server-rendered page gets those broadcast [since it was
rendered](#server-rendered-pages-since); signed streams, whispers and presence work out of the
box, and so do Rails' `turbo_stream_from` tags with [`@cabby/web/turbo`](#turbo-streams).

## Install

The package is not on the npm registry, so `npm install @cabby/web` will not find it. Install it
from GitHub, or from the file attached to a release; either way it is imported as `@cabby/web`.

```sh
npm install github:cabbyhq/cabby-web#v0.5.0
npm install https://github.com/cabbyhq/cabby-web/releases/download/v0.5.0/cabby-web-0.5.0.tgz
```

Installing from GitHub builds the package on your machine (npm fetches its build tools for that
step only); the release file is already built. Rails apps on
[cabby-rails](https://github.com/cabbyhq/cabby-rails) with import maps get the client from the
gem and need neither.

### Without a bundler

Each release also carries `cabby-web.min.js`, the whole client in one ES module (`dist/` after a
build). Serve it from your site and import it, directly or through an import map:

```html
<script type="importmap">
  { "imports": { "@cabby/web": "/js/cabby-web.min.js" } }
</script>
<script type="module">
  import { createClient } from "@cabby/web";
  const room = createClient("/cable").stream("room-1");
  room.on("message", (data) => console.log(data));
</script>
```

Copy the file to your own site rather than linking the release: GitHub serves release files as
downloads, not as JavaScript.

## Quick start

```js
import { createClient } from "@cabby/web";

const cabby = createClient("wss://cable.example.com/cable");
const room = cabby.stream("room-1");
room.on("message", (data) => console.log(data));
```

A channel of your app, an action, a whisper and presence:

```js
const chat = cabby.channel("ChatChannel", { room: 1 });
await chat.ready();
chat.perform("speak", { text: "hi" });

const room = cabby.signedStream(signedName); // from Cabby.sign_stream in cabby-rails
room.whisper({ typing: true });
room.presence.join(user.id, { name: user.name });
room.on("presence", ({ type, id }) => console.log(type, id)); // "join" or "leave"
const { total, records } = await room.presence.info();
```

## API

`createClient(url, options)` returns a client and connects it. A relative URL (`"/cable"`)
resolves against the page.

| Option | Default | |
|---|---|---|
| `token` | none | A JWT, or a function returning one (or a promise), called before each connection attempt |
| `refreshToken` | none | A function returning a new JWT (or a promise), called after the server answers `token_expired`; that token is used from then on |
| `tokenParam` | `"jid"` | The URL's query parameter that holds a token, the server's `--jwt_param`; once `refreshToken` has run, if the URL has it, it carries the new token, or is left out without one |
| `reconnect` | `{ minDelay: 500, maxDelay: 10000 }` | Retry delays in ms, doubling with jitter; `false` to stay disconnected |
| `pingInterval` | `3000` | The server's `--ping_interval`, in ms |
| `missedPings` | `2` | Pings that may go missing before the connection counts as dead and is replaced |
| `historyTimeout` | `5000` | How long a subscription waits for the answer to a history request, in ms; for one sent with the subscribe, from the confirmation |
| `WebSocket` | the global one | A WebSocket implementation, for runtimes without a global |
| `codec` | extended JSON | WebSocket frame encoder and decoder, see [Binary codecs](#binary-codecs) |
| `fallback` | none | Transport to use if WebSocket cannot connect, see [HTTP long polling](#http-long-polling) |
| `fallbackAfter` | `1` | Consecutive failed WebSocket attempts before switching |
| `transport` | none | Open this transport directly on each connection |
| `autoConnect` | `true` | `false` waits for `connect()` |

Client:

- `stream(name, options)`, `signedStream(signedName, options)`, `turboStream(signedName,
  options)`, `channel(name, params, options)`: a subscription (the same identifier gives the same
  one). `options.since`: see [Server-rendered pages](#server-rendered-pages-since).
- `connect()`, `close()`; `state` (`idle`, `connecting`, `connected`, `closed`), `sessionId`,
  `restored`.
- `on("connect", ({ restored, reconnected }) => ...)`,
  `on("disconnect", ({ reason, willReconnect }) => ...)`. `on` returns a function that removes
  the listener.

Subscription:

- `ready()`: resolves when the server confirms, rejects when it refuses. A subscribe the server
  leaves unanswered (the server sends nothing when the application fails to handle it) is sent
  again until it is confirmed or refused, after waits that grow from 1–2 s to 15–30 s and start
  over on each new connection.
- `perform(action, data)`, `whisper(data)`: `false` when not subscribed (nothing is sent).
- `presence.join(id, info)`, `presence.leave()`, `presence.info()`.
- `unsubscribe()`; `state` (`pending`, `subscribed`, `rejected`, `closed`), `identifier`;
  `syncedAt`, the server time (unix seconds) up to which it has every message.
- Events: `message` `(data, { stream, epoch, offset })`, `subscribe` `({ restored })`,
  `reject`, `presence` `({ type, id, info })`, `history` `({ ok, initial })`.

Also exported: `tokenFromPage(options)`, a ready-made `refreshToken` (see [Tokens](#tokens)).
From `@cabby/web/turbo`: `startTurboStreams(client, options)` (see [Turbo Streams](#turbo-streams)).

## Binary codecs

The default client speaks `actioncable-v1-ext-json`. Import one of the optional codecs to use
binary WebSocket frames. Each module is self-contained and adds no dependencies.

```js
import { createClient } from "@cabby/web";
import { msgpackCodec } from "@cabby/web/msgpack";

const cabby = createClient("/cable", { codec: msgpackCodec() });
```

For Protobuf, import `protobufCodec` from `@cabby/web/protobuf` and pass `codec: protobufCodec()`.
The defaults negotiate `actioncable-v1-ext-msgpack` and `actioncable-v1-ext-protobuf`. Both
carry signed session restore and stream history. Pass `{ extended: false }` to either factory
for a server using the base `actioncable-v1-msgpack` or `actioncable-v1-protobuf` protocol.
Base Protobuf replies omit session and stream positions. For presence, use JSON or MessagePack:
the Protobuf schema has no presence fields or commands, so `presence.join()`, `leave()` and
`info()` fail with a clear error when `protobufCodec()` is active.

`@cabby/web/msgpack` also exports `encodeMsgpack(value)` and `decodeMsgpack(bytes)`. These
handle JSON values and `Uint8Array` byte strings. Decoding requires one complete value, unique
string map keys, safe integers and at most 128 nested containers. Custom WebSocket codecs
implement the `Codec` interface exported from `@cabby/web`.

## HTTP long polling

Enable the server's long-polling endpoint (`--poll`, default `/lp`) and pass its URL to
`longPolling`. The client can then connect even on networks that block WebSocket upgrades.

```js
import { createClient } from "@cabby/web";
import { longPolling } from "@cabby/web/long-polling";

const cabby = createClient("/cable", {
  fallback: longPolling("/lp"),
  fallbackAfter: 1,
});
```

A failed upgrade, a close before `welcome` or a stalled handshake counts as a failed attempt.
A welcome resets the count. Once WebSocket has connected, at least two consecutive pre-welcome
failures are required before switching, so a brief server restart retries WebSocket first. An
explicit server disconnect follows the usual reconnect and token refresh rules. Once HTTP reaches
`welcome`, automatic retries keep using HTTP; if an HTTP fallback attempt fails before `welcome`
(for example, HTTP 404 when polling is not enabled), the next retry tries WebSocket again. A later
`close()` followed by `connect()` also starts with WebSocket. To use HTTP from the start, pass
`{ transport: longPolling("/lp") }`.

A relative endpoint resolves against the cable URL using HTTP or HTTPS. Only `http:` and `https:`
endpoints are accepted, and a `wss://` cable URL refuses an `http://` polling endpoint. Use a
trusted endpoint: the opening request receives the cable query parameters, including the full
signed `sid` on reconnect (dropped from subsequent polls once the poll id is issued) and the JWT
under `tokenParam` (default `jid`). Keep credentials in the client options or cable URL so
`refreshToken` can replace them. HTTP always uses newline-delimited JSON, even with a binary
WebSocket codec. The server must expose `X-Anycable-Poll-ID` or `X-Cabby-Poll-ID` on the initial
response and accept `X-Anycable-Poll-ID` on later POSTs. For a cross-origin endpoint, configure
CORS to allow the request headers and expose the response header.

| `longPolling(url, options)` | Default | |
|---|---|---|
| `cooldown` | `100` | Milliseconds between idle polls |
| `sendBuffer` | `50` | Milliseconds to batch outgoing commands before interrupting an idle poll |
| `credentials` | `"same-origin"` | Fetch credentials mode |
| `fetch` | global `fetch` | Fetch implementation |
| `tokenHeader` | none | Send the JWT in this header instead of the query (for Cabby, use `"X-JID"` or `"X-<jwt_param>"`; `"Authorization"` sends `Bearer <token>` for custom proxies) |

Local heartbeats use `pingInterval` while the server holds a poll open. They leave the last
server time used for history intact. After a minute without a response the heartbeats stop
so the client can detect a stalled request.

For import maps, pin the optional modules to the corresponding standalone build in `dist/`.
These new entry points require a build with the unreleased changes.

| Import | File |
|---|---|
| `@cabby/web/msgpack` | `cabby-web-msgpack.min.js` |
| `@cabby/web/protobuf` | `cabby-web-protobuf.min.js` |
| `@cabby/web/long-polling` | `cabby-web-long-polling.min.js` |

## Tokens

The token goes to the server as the WebSocket subprotocol `cabby-token.<jwt>`; a token already in
the URL's query (`?jid=`) works too, and the subprotocol one wins when both are there. When the
server answers `token_expired`, a client with `refreshToken` (or a token function) reconnects with
a new token; any other `reconnect: false` from the server stops the client. A `refreshToken` that
fails is asked again after the reconnect delay; one that gives no token lets the client connect
without one (the server then asks the app, if it can). Whether it gives a token or none, the
expired token in the URL (`tokenParam`), if the URL has one, is not sent again: the new token
takes its place, or the parameter is left out. When the server still answers `token_expired` after
a refresh that gave no token, before any connection is welcomed, the client stops. Whenever the
last refresh gave no token and no connection was welcomed since, `connect()` asks `refreshToken`
again before it connects, also after the server stopped the client with `unauthorized`.

`tokenFromPage()` loads the current page again in the background (with its cookies, and not from
the cache) and reads the new token from its `<meta name="cabby-token">`, else from the `jid`
query parameter of its `<meta name="action-cable-url">`, the tags `cabby_token_meta_tag` and
`action_cable_with_jwt_meta_tag` render in cabby-rails:

```js
import { createClient, tokenFromPage } from "@cabby/web";

const url = document.querySelector('meta[name="action-cable-url"]').content; // the token is in it
const cabby = createClient(url, { refreshToken: tokenFromPage() });

// or with the token in a meta tag of its own
const token = document.querySelector('meta[name="cabby-token"]').content;
createClient("wss://cable.example.com/cable", { token, refreshToken: tokenFromPage() });
```

Options: `url` (the page to load, default the current one) and `param` (the query parameter,
default `jid`, cabby-rails' `jwt_param`).

## Sending the session id with requests

`sessionId` is the id the server skips when a broadcast says `exclude_socket`. Send it as
`X-Socket-ID` with the app's own requests, and cabby-rails' `to_others: true` leaves this client
out of the broadcasts that request makes. It is set once the client is connected, and can change
after a reconnect, so read it for each request:

```js
fetch("/messages", { method: "POST", headers: { "X-Socket-ID": cabby.sessionId ?? "" }, body });
```

[`startTurboStreams`](#turbo-streams) adds it to Turbo's requests (links, forms) to the page's
own origin only. When Cabby signs the session id, `sessionId` and the header contain only the
id. The client keeps the restore token for the next connection. Without `startTurboStreams`,
add the header in a `turbo:before-fetch-request` listener.

```js
document.addEventListener("turbo:before-fetch-request", (event) => {
  const { fetchOptions, url } = event.detail;
  if (cabby.sessionId && url.origin === location.origin) fetchOptions.headers["X-Socket-ID"] = cabby.sessionId;
});
```

The id names this client's connection, so what is skipped is this client's own subscriptions:
its streams and channels, and the `turbo_stream_from` tags once `startTurboStreams` runs them on
this client. Without it, those tags subscribe through Turbo's own connection, which has no id to
send: a broadcast to them still reaches the page that made the request.

## Turbo Streams

`startTurboStreams(client, options)`, from `@cabby/web/turbo`, runs the
`<turbo-cable-stream-source>` elements that `turbo_stream_from` renders on the client, in place
of Turbo's own Action Cable connection: one connection for the page, Turbo Stream actions missed
during a disconnect applied after the reconnect, and the session id on Turbo's requests, so a
broadcast `to_others` leaves the page that made the request out. About 1.3 KB minified and
gzipped, on top of the client.

It must run before `@hotwired/turbo-rails` is evaluated, so call it in a module of its own and
import that module first: imports run before the code of the module that imports them, so a call
next to `import "@hotwired/turbo-rails"` comes too late. turbo-rails then keeps this element and
opens no connection; everything else it does stays.

```js
// cabby.js
import { createClient } from "@cabby/web";
import { startTurboStreams } from "@cabby/web/turbo";

export const cabby = createClient("/cable");
startTurboStreams(cabby);

// application.js
import "./cabby.js"; // first
import "@hotwired/turbo-rails";
```

With an import map, pin `@cabby/web/turbo` to `cabby-web-turbo.min.js` (attached to each release,
`dist/` after a build) next to `cabby-web.min.js`, and the setup module too:

```html
<script type="importmap">
  {
    "imports": {
      "@hotwired/turbo-rails": "/js/turbo.min.js",
      "@cabby/web": "/js/cabby-web.min.js",
      "@cabby/web/turbo": "/js/cabby-web-turbo.min.js",
      "cabby": "/js/cabby.js",
      "application": "/js/application.js"
    }
  }
</script>
<script type="module">import "application";</script>
```

with `import "cabby";` as the first line of `application.js`.

| Option | Default | |
|---|---|---|
| `closeDelay` | `300` | How long, in ms, a subscription stays open after its last element has gone; an element for the same stream on the next page (a Turbo Drive visit) keeps it. `0` or `false` closes it at once |
| `sessionHeader` | `"X-Socket-ID"` | The header that carries `sessionId` on Turbo's requests to the page's own origin; `false` sends none |

The element takes what turbo-rails' does: `channel`, `signed-stream-name` (a change subscribes
again), and `data-*` attributes as snake_case params; and `since`, the server time (unix
seconds) the page was rendered at (see below; not a param, so it does not change the
subscription). It has `connected` while its subscription is confirmed, and hands each message to
Turbo as a `message` event. Elements for the same stream share one subscription. Elements in a
Turbo preview (a cached page shown while the fresh one loads) do not subscribe, and a
subscription waiting out its `closeDelay` stays open while a preview is shown: the fresh page
decides.

### `since` on the element

An element with `since` asks for the broadcasts made to its stream since then, so those made
between the render and the subscribe are applied (see
[Server-rendered pages](#server-rendered-pages-since)). Across Turbo Drive visits:

- An element with `since` that finds its stream's subscription without elements (the previous
  page's, kept for `closeDelay`) replaces it with a new one that asks from its `since`. The
  broadcasts made after the new page was rendered and before it replaced the old one went to the
  old page; they come again, to the new one. A visit between two pages with the stream costs an
  `unsubscribe` and a `subscribe`.
- An element with `since` that joins a subscription other elements are using keeps it and asks
  for nothing: what was broadcast after its `since` and before it came in was applied to the page
  before its HTML was there, and is not applied again. This is the case of a `turbo_stream_from`
  inside content added to a page that already has the stream (a frame, a stream action).
- An element without `since` joins the subscription as in 0.3.0: a visit between pages with the
  same stream subscribes again only after `closeDelay`.
- `since` is used once, when the element first subscribes: an element moved in the page (a
  `data-turbo-permanent` one, carried to the next page) keeps its subscription.
- Before Turbo keeps a copy of the page for its cache, each `since` is set to the time up to
  which its subscription has every message (`syncedAt`): the copy shows the page as it was left,
  not as it was rendered. A page restored from it (the back button) gets what was broadcast
  since it was left, plus, again, the broadcasts of up to a few seconds before (the last server
  ping).

Each element reports the answer to its history requests as a `cabby:history` event that
bubbles, with the subscription's `history` event as `detail`: one `document.addEventListener`
serves the page (see the recipes below).

Called after turbo-rails has defined the element, `startTurboStreams` throws
`<turbo-cable-stream-source> is already defined, most likely by @hotwired/turbo-rails; call
startTurboStreams() in a module imported before @hotwired/turbo-rails`. Called again with the
same client it does nothing; with another client it throws.

## Recovery

The client remembers the full `sid` from the server's welcome and the stream position
(`stream`, `epoch`, `offset`) of each message. On reconnect it sends the full value as `?sid=`,
including the restore token when present. If the server disconnects the client with
`session_moved`, another connection has taken over the session. The client drops the old
`sid` and starts a fresh session on its next connection.

- Session restored: the server keeps the subscriptions; the client asks each one for the
  messages after its last position.
- Not restored: the client subscribes again with the same history request.

A stream the client has a position for is asked from that position (its highest offset, but
see below for a request that got no answer); the server uses `since` (the time of the last
server ping, in seconds) only for streams the client has received nothing from, so a message is
not delivered twice. Being in whole seconds, `since` can also bring messages published up to a
second before the subscription began. Missed messages are delivered in stream order; `history`
reports `{ ok: false }` when the server could not send them, or did not answer within
`historyTimeout`. The held messages are then delivered as they arrived and, until an answer
comes, each reconnect asks again from the same point (the same `since` and stream positions),
as it does when the connection drops during the wait. The answer brings the missed messages and
those delivered meanwhile, which are dropped as repeats. An answer that comes after the timeout
is used the same way, without a second `history` event.

Each message is delivered once. Two broadcasts published at the same moment can reach a client
out of offset order: the later of the two to arrive is delivered when it arrives, and only a
real repeat is dropped. The client tells them apart by the offsets it delivered lately, up to
128 behind the stream's highest and, while a history request waits for its answer, by the
offsets it skipped (up to 128 runs of them per stream), so a missed message is delivered however
many newer ones came first.

Restored sessions and history need a broker on the server (`--broker=memory` or
`--presets=broker`, or the Redis, NATS, SQLite or PostgreSQL broker); without one the
subscriptions still come back.

## Server-rendered pages: `since`

A page rendered on the server shows the state as of its render; the browser subscribes a little
later, and what was broadcast in between is in neither. Give the subscription the time of the
render, in unix seconds of the server's clock, and its first subscribe asks for the broadcasts
since then:

```js
const renderedAt = Number(document.querySelector("#room").dataset.renderedAt); // e.g. Time.now.to_i
const room = cabby.stream("room-1", { since: renderedAt });
```

The answer is handled as after a reconnect: messages that arrive meanwhile are held, then all
are delivered in stream order, each once; `history` reports `{ ok: true, initial: true }`, or
`{ ok: false, initial: true }` when the server could not answer (no broker) or did not answer
within `historyTimeout`; an unanswered request is asked again, unchanged, after the next
reconnect. `since` is used only by the call that creates the subscription: for an identifier
already subscribed, the existing subscription is returned as it is (it has delivered everything
since it began). For Turbo Streams, render the element's `since` attribute
([above](#since-on-the-element)).

`initial` tells the two failures apart. After a reconnect (`initial` absent) the page missed
messages the server no longer has, and loading the page again fixes it. A failed first request
(`initial: true`) would most likely fail again after a reload, on a server without a broker for
example; reloading then would loop.

Load the state again whenever a catch-up fails (a fetch cannot loop):

```js
room.on("history", ({ ok }) => {
  if (!ok) loadMessages();
});

// Turbo Streams: the elements report it on the document
document.addEventListener("cabby:history", async ({ detail }) => {
  if (detail.ok) return;
  const html = await (await fetch(location.href)).text();
  const fresh = new DOMParser().parseFromString(html, "text/html");
  document.querySelector("#messages").replaceWith(fresh.querySelector("#messages"));
});
```

Or reload the page, only after a reconnect:

```js
document.addEventListener("cabby:history", ({ detail }) => {
  if (!detail.ok && !detail.initial) location.reload();
});
```

(`room.on("history", ({ ok, initial }) => ...)` for a subscription of your own.) On a server
without a broker this reloads once after each lost connection, never in a loop.

What `since` cannot promise:

- Whole seconds: the broadcasts of the second the page was rendered in come again, also those
  made just before the render, which the page already shows. Turbo drops a repeated `append` or
  `prepend` whose element has an id already in the target (Rails' `dom_id` partials do); `replace`,
  `update` and `remove` are the same the second time; other actions are applied twice.
- Two clocks: `since` comes from the app server's clock and is compared with the Cabby server's.
  A clock ahead of Cabby's loses the broadcasts of the difference; keep both on NTP.
- What the server no longer keeps (`--history_ttl`, 300 s by default; `--history_limit`, 100
  messages per stream): it sends what it still has and confirms, so `ok: true` cannot tell. A
  stream with nothing stored (never used, or all expired) is confirmed too, so a quiet stream is
  not a failure. A page older than the TTL, from Turbo's cache for example, misses what expired.
- Elements joining a subscription in use do not catch up (see [above](#since-on-the-element)).
- An element kept in place when the page is refreshed by morphing keeps its subscription: the
  refreshed page's `since` is not asked for.

## Server flags

| Feature | Cabby flags |
|---|---|
| `stream(name)` | `--public_streams` (or `--public`) |
| `signedStream(name)` | `--streams_secret` (or `--secret`) |
| `turboStream(name)`, `startTurboStreams` | `--turbo_streams`, with `--turbo_streams_secret`, `--streams_secret` or `--secret` |
| Whispers | on for public streams; `--streams_whisper` for signed ones |
| Presence, history, restored sessions, `since` | a broker, e.g. `--broker=memory` |
| JWT | `--jwt_secret` (`--enforce_jwt` to require it) |
| HTTP long polling | `--poll` (default `/lp`) |

## Not supported yet

- Durable Streams over HTTP
- the SSE fallback
- the Pusher protocol

## Compatibility

Cabby 0.5.5 or later (tested with 0.5.5); `@cabby/web/turbo` and `since` were tested with Cabby
0.5.9 and turbo-rails 2.0.23 (Turbo 8.0.23). Current browsers. The package targets Node 22 or later
(global `WebSocket`) and was tested on Node 25.8.1; other runtimes work with the `WebSocket`
option. The server also works with `@rails/actioncable` and `@anycable/web`.

## Development

```sh
npm install
npm run typecheck
npm test                                        # unit tests, scripted socket
CABBY_BIN=/path/to/cabby npm run test:integration
npm run build && npm run size && npm run smoke
```

`npm run build` writes `dist/`: the ES modules with their type declarations, and one
standalone minified ES module for the client and each optional entry point. Releases are
described in [RELEASING.md](RELEASING.md).

The integration tests start the `cabby` binary that `CABBY_BIN` names, or the one on the `PATH`,
and are skipped without one. The tests run the TypeScript sources directly through Node's type
stripping; they were run on Node 25.8.1.

## License

MIT
