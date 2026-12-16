# Changelog

## 0.6.0 (2026-12-16)

Optional MessagePack and Protobuf WebSocket codecs, and an HTTP long-polling transport with
automatic fallback when WebSocket upgrades are blocked.

- Use `msgpackCodec()` from `@cabby/web/msgpack` or `protobufCodec()` from `@cabby/web/protobuf`
  for binary WebSocket frames. Both support extended and base protocols. Extended JSON remains
  the default. The MessagePack module also exports `encodeMsgpack` and `decodeMsgpack`.
- Set `fallback: longPolling("/lp")` from `@cabby/web/long-polling` to switch to HTTP when
  WebSocket fails before welcome. `fallbackAfter` controls the number of failed attempts.
  Set `transport` to use HTTP directly. Polling batches commands and uses the client's
  reconnect, token refresh and session recovery logic.
- The optional modules ship as separate ES modules with declarations and standalone
  minified builds. The package still has no runtime dependencies.

## 0.5.0 (2026-12-15)

Signed restore credentials stay on the WebSocket connection, `session_moved` starts a fresh
session, and expired tokens leave the URL after `refreshToken`.

- With Cabby 0.8.0, `sessionId` and Turbo's `X-Socket-ID` header carry only the session id.
  The client sends the full signed `sid` on WebSocket reconnects. After a `session_moved`
  disconnect it reconnects with a fresh session and subscribes again.
- The repository moved to `github.com/cabbyhq/cabby-web`; links, package metadata and install
  commands name the new location.
- After `refreshToken` runs, the expired token in the URL's query is no longer sent: the token
  parameter (`tokenParam`, a new option, default `jid`, the server's `--jwt_param`), if the URL has
  it, carries the new token, or is left out of the URL when the refresh gives none. A `refreshToken` that gives no
  token (after a logout, say) used to leave the expired token in the URL, so the server answered
  `token_expired` again and the client reconnected without end; it now connects with no token at
  all. If the server still answers `token_expired` after such a refresh, before any connection is
  welcomed, the client stops, as for any other `reconnect: false`. Whenever the last refresh gave
  no token and no connection was welcomed since, `connect()` asks `refreshToken` again before it
  connects, also after the server stopped the client with `unauthorized`.

## 0.4.1 (2026-11-30)

The session header stays on the page's own origin, and a subscribe the server leaves unanswered
is sent again.

- The session header (`sessionHeader` of `startTurboStreams`, `X-Socket-ID` by default) is added
  only to requests to the page's own origin: a `<turbo-frame src>` or a visit to another origin
  goes without it. A request whose URL Turbo does not give goes without it too.
- A subscription the server has not answered is requested again, with increasing delays: when
  the application fails to handle a `subscribe`, the server sends neither a confirmation nor a
  rejection, and the subscription stayed pending on a healthy connection. The subscribe is sent
  again after a random 50 to 100 % of 2 s, 4 s, 8 s and so on, up to 30 s, until it is confirmed
  or rejected, the subscription is closed or the connection ends; a new connection starts again
  from the first wait. Each send carries the same history request and the current presence; a
  presence joined after the first send is joined again after the confirmation. A second
  confirmation of the same subscription changes nothing (no second `subscribe` event or `join`).
  The wait for the answer to a history request sent with the subscribe (`historyTimeout`) starts
  at the confirmation, so an unanswered subscribe reports no `history` event.

## 0.4.0 (2026-11-30)

A server-rendered page gets the broadcasts made between its render and its subscribe, also
across Turbo Drive visits.

- `since` (unix seconds) for `stream`, `signedStream`, `turboStream` and `channel`, as a new last
  argument `{ since }`: the first subscribe asks for the broadcasts since then, with the history
  logic of a reconnect (held, delivered in order, each once, asked again until answered). Used
  only when the call creates the subscription; an existing one is returned as it is.
- The `history` event says `initial: true` for that first request, so an app can tell a failed
  first request (which a reload would not fix) from a failed catch-up after a reconnect. Events
  of subscriptions without `since` are unchanged (`{ ok }`).
- `Subscription.syncedAt`: the server time up to which the subscription has every message.
- `<turbo-cable-stream-source since="...">`: the element's first subscribe asks from `since`
  (not a param: the identifier does not change). An element with `since` that finds its stream's
  subscription without elements (kept for `closeDelay` across a visit) replaces it with one that
  asks from its `since`, so the broadcasts made while the next page was on its way reach it;
  joining a subscription other elements use, or without `since`, it works as before.
- Before Turbo caches a page, each `since` is set to the subscription's `syncedAt`: a page
  restored from the cache gets what was broadcast after it was left.
- The elements dispatch `cabby:history` (it bubbles; `detail` is the `history` event), so a page
  needs one `document.addEventListener` to react to a failed catch-up.
- README: server-rendered pages and `since`, two recipes for a failed catch-up (load the state
  again; reload the page only after a reconnect, which cannot loop), and what `since` cannot
  promise.

## 0.3.0 (2026-11-30)

Rails' `turbo_stream_from` tags run on the client: one connection, recovery and the session id
for Turbo Streams. A history request that got no answer is asked again from the same point.

- `@cabby/web/turbo`, a second entry point, and `cabby-web-turbo.min.js`, its single-file build
  (about 1.1 KB minified and gzipped; the client does not grow). `startTurboStreams(client,
  options)` defines `<turbo-cable-stream-source>` on the client; imported before
  `@hotwired/turbo-rails`, turbo-rails keeps it and opens no Action Cable connection.
- The element takes turbo-rails' attributes (`channel`, `signed-stream-name`, `data-*` params),
  has `connected` while its subscription is confirmed, and hands each message to Turbo. Elements
  for one stream share its subscription; a subscription stays open for 300 ms after its last
  element has gone (`closeDelay`), so a Turbo Drive visit between pages with the same stream does
  not subscribe again. Elements in a Turbo preview do not subscribe.
- Turbo's requests carry `sessionId` as `X-Socket-ID` (`sessionHeader`), so broadcasts to others
  leave the page that made the request out.
- Set up after turbo-rails, `startTurboStreams` throws an error that says to import it first.
- Fixed: after a history request that got no answer, the next reconnect asks again from the
  same point for every stream, as documented. 0.2.0 asked from the positions of the messages
  delivered meanwhile, so the messages between the old positions and those were never asked for
  again. The request is now sent unchanged until an answer comes, also after a disconnect during
  the wait; the messages delivered meanwhile come back in the answer and are dropped, and the
  missed ones are delivered however many newer ones came first (while it waits, the client keeps
  up to 128 runs of skipped offsets per stream). An answer that comes after the timeout ends the
  wait the same way.

## 0.2.0 (2026-11-30)

A message that arrives late is no longer dropped, and an expired token can be refreshed.

- Fixed: a message that arrives after a later one of its stream is delivered. Two broadcasts
  published at the same moment can reach a client out of offset order, and 0.1.0 dropped the
  second to arrive as a repeat. The client now remembers the offsets each stream delivered
  lately (up to 128 behind its highest) and drops only a real repeat. This also holds for the
  messages held during a history request that got no answer.
- `refreshToken`: called when the server answers `token_expired`; the client reconnects with the
  token it gives and keeps it.
- `tokenFromPage()`, a ready-made `refreshToken`: loads the page again in the background and
  reads the new token from its `cabby-token` meta tag, or from the `jid` parameter of its
  `action-cable-url` meta tag.
- README: sending `sessionId` as `X-Socket-ID` with `fetch` and with Turbo's requests, for
  broadcasts to everyone but this client.

## 0.1.0 (2026-11-29)

The first release: a browser connects to Cabby and keeps its messages across short disconnects.

- `createClient(url, options)`, on Action Cable's extended JSON protocol
  (`actioncable-v1-ext-json`).
- Reconnection with exponential backoff and jitter; a server `disconnect` with
  `reconnect: false` is honored; a connection that misses pings is replaced.
- Session recovery: the previous session id goes as `?sid=`; a restored session asks for the
  missed messages with `history`, one that is not restored subscribes again with them. Messages
  are delivered once and in stream order; `restored` and the `history` event say what happened.
  A history request that gets no answer within `historyTimeout` (5 s) stops holding messages and
  is asked again on the next reconnect.
- Public streams, signed streams and Turbo signed stream names; channels with params and
  `perform`.
- Whispers, and presence: `join`, `leave`, `info` and join/leave events, joined again after a
  reconnect.
- JWT as the `cabby-token.<jwt>` subprotocol; a token function gives a new token for each
  connection and after `token_expired`.
- ES modules with type declarations, no runtime dependencies; the `WebSocket` option for
  runtimes without a global one.
