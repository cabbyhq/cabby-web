import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client, type DisconnectEvent } from "../../src/index.ts";
import { SKIP, gate, jwt, sleep, startServer, waitFor, type Server } from "./server.ts";

const JWT_SECRET = "jwt-secret";
const now = () => Math.floor(Date.now() / 1000);
const token = (user: string, exp = now() + 300) => jwt({ ext: JSON.stringify({ user }), exp }, JWT_SECRET);

describe("JWT authentication and server disconnects", { skip: SKIP }, () => {
  let server: Server;
  const clients: Client[] = [];
  const open = (options: Parameters<typeof createClient>[1], url = server.url) => {
    const net = gate();
    const c = createClient(url, { WebSocket: net.WebSocket, reconnect: { minDelay: 50, maxDelay: 200 }, ...options });
    clients.push(c);
    const disconnects: DisconnectEvent[] = [];
    c.on("disconnect", (e) => disconnects.push(e));
    return { c, net, disconnects };
  };

  before(async () => {
    server = await startServer([
      `--jwt_secret=${JWT_SECRET}`,
      "--enforce_jwt",
      "--norpc",
      "--public_streams",
      "--broker=memory",
      "--broadcast_adapter=http",
    ]);
  });
  after(async () => {
    for (const c of clients) c.close();
    await server?.stop();
  });

  test("a valid token in the cabby-token. subprotocol is accepted", async () => {
    const { c, net } = open({ token: token("ann") });
    const room = c.stream("jwt-room");
    await room.ready();
    assert.equal(c.state, "connected");
    assert.equal(net.sockets[0]?.protocol, "actioncable-v1-ext-json");
  });

  test("a bad token is refused and the client does not retry", async () => {
    const { c, net, disconnects } = open({ token: jwt({ ext: "{}" }, "wrong-secret") });
    await waitFor(() => disconnects.length === 1, "the refusal");
    assert.deepEqual(disconnects, [{ reason: "unauthorized", willReconnect: false }]);
    await sleep(400);
    assert.equal(net.sockets.length, 1);
    assert.equal(c.state, "closed");
  });

  test("no token is refused when the server enforces JWT", async () => {
    const { disconnects } = open({});
    await waitFor(() => disconnects.length === 1, "the refusal");
    assert.deepEqual(disconnects, [{ reason: "unauthorized", willReconnect: false }]);
  });

  test("an expired token is replaced through the token function", async () => {
    const tokens = [token("bob", now() - 10), token("bob")];
    let calls = 0;
    const { c, disconnects } = open({ token: () => tokens[Math.min(calls++, 1)]! });
    const connected = new Promise((resolve) => c.on("connect", resolve));
    await connected;
    assert.deepEqual(disconnects, [{ reason: "token_expired", willReconnect: true }]);
    assert.equal(calls, 2);
  });

  test("an expired token in the URL is replaced through refreshToken", async () => {
    let calls = 0;
    const refreshToken = async () => {
      calls++;
      return token("eve");
    };
    const { c, net, disconnects } = open({ refreshToken }, `${server.url}?jid=${token("eve", now() - 10)}`);
    await c.stream("jwt-room").ready();
    assert.deepEqual(disconnects, [{ reason: "token_expired", willReconnect: true }]);
    assert.equal(calls, 1);
    assert.equal(net.sockets.length, 2);
  });

  test("a refreshToken with no token drops the expired one from the URL", async () => {
    const { c, net, disconnects } = open({ refreshToken: () => undefined }, `${server.url}?jid=${token("fay", now() - 10)}`);
    await waitFor(() => disconnects.length === 2, "the second disconnect");
    assert.deepEqual(disconnects, [
      { reason: "token_expired", willReconnect: true },
      { reason: "unauthorized", willReconnect: false },
    ]);
    assert.equal(net.sockets.length, 2);
    assert.equal(c.state, "closed");
  });

  test("a server disconnect that says not to reconnect is honored", async () => {
    const { c, net, disconnects } = open({ token: token("carl") });
    await c.stream("jwt-room").ready();
    await server.command("disconnect", { identifier: JSON.stringify({ user: "carl" }), reconnect: false });
    await waitFor(() => disconnects.length === 1, "the disconnect");
    assert.deepEqual(disconnects, [{ reason: "remote", willReconnect: false }]);
    await sleep(400);
    assert.equal(net.sockets.length, 1);
    assert.equal(c.state, "closed");
  });

  test("a server disconnect that allows a reconnect is followed by one", async () => {
    const { c, disconnects } = open({ token: token("dora") });
    await c.stream("jwt-room").ready();
    const reconnected = new Promise((resolve) => {
      let n = 0;
      c.on("connect", () => ++n === 1 && resolve(undefined));
    });
    await server.command("disconnect", { identifier: JSON.stringify({ user: "dora" }), reconnect: true });
    await reconnected;
    assert.deepEqual(disconnects, [{ reason: "remote", willReconnect: true }]);
  });
});
