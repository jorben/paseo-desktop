import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, expect, test } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { createHostTransportFactory, HostTransportBudget } from "./index.js";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});
async function endpoint() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return { wss, url: `ws://127.0.0.1:${address.port}/ws` };
}
test("connector retains per-attempt headers and WebSocket subprotocols", async () => {
  const server = await endpoint();
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url)({
    url: server.url,
    headers: { Authorization: "Bearer example" },
    protocols: ["paseo-test"],
  });
  cleanup.push(async () => transport.close());
  const [socket, request] = (await connected) as [WebSocket, import("node:http").IncomingMessage];
  expect(request.headers.authorization).toBe("Bearer example");
  expect(socket.protocol).toBe("paseo-test");
});
test("a slow consumer cannot exceed the shared byte budget and close releases reserved bytes", async () => {
  const server = await endpoint();
  const budget = new HostTransportBudget(4 * 1024 * 1024);
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url, budget)({ url: server.url });
  cleanup.push(async () => transport.close());
  const ready = new Promise<void>((resolve) => transport.onOpen(resolve));
  const [socket] = (await connected) as [WebSocket];
  socket.pause();
  await ready;
  const frame = new Uint8Array(1024 * 1024);
  const writes = Array.from({ length: 4 }, () => transport.send(frame));
  const drained = Promise.allSettled(writes);
  expect(budget.bufferedBytes).toBe(4 * 1024 * 1024);
  expect(() => transport.send(frame)).toThrow("Connected host buffer limit reached");
  expect(budget.bufferedBytes).toBeLessThanOrEqual(budget.limit);
  transport.close();
  await expect.poll(() => budget.bufferedBytes).toBe(0);
  await drained;
});
test("direct connector preserves 25 MiB binary frames in both directions", async () => {
  const server = await endpoint();
  const connected = once(server.wss, "connection");
  const transport = createHostTransportFactory(server.url)({ url: server.url });
  cleanup.push(async () => transport.close());
  const ready = new Promise<void>((resolve) => transport.onOpen(resolve));
  const received = new Promise<Uint8Array>((resolve, reject) => {
    transport.onMessage((bytes, binary) => binary && resolve(bytes as Uint8Array));
    transport.onError(reject);
  });
  const [socket] = (await connected) as [WebSocket];
  await ready;
  const bytes = new Uint8Array(25 * 1024 * 1024).fill(173);
  const echoed = once(socket, "message");
  const sending = transport.send(bytes);
  const [sent, binary] = await echoed;
  expect(binary).toBe(true);
  expect(Buffer.from(sent as Uint8Array).equals(bytes)).toBe(true);
  socket.send(bytes);
  expect(Buffer.from(await received).equals(bytes)).toBe(true);
  await sending;
});

/** An origin daemon that admits one client, opens host routes, and echoes route text frames. */
async function fakeOriginDaemon() {
  const server = await endpoint();
  const hellos: { auth?: unknown }[] = [];
  const routedServerIds: string[] = [];
  const routedFrames: string[] = [];
  const sockets: WebSocket[] = [];
  const send = (socket: WebSocket, message: unknown) =>
    socket.send(JSON.stringify({ type: "session", message }));
  server.wss.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("message", (raw, binary) => {
      if (binary) return;
      const frame = JSON.parse(raw.toString("utf8"));
      if (frame.type === "hello") {
        hellos.push(frame);
        send(socket, {
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv-origin",
            hostname: "origin",
            version: "0.18.3",
            features: { connectedHosts: true },
          },
        });
        return;
      }
      const message = frame.type === "session" ? frame.message : null;
      if (message?.type === "hosts.route.open.request") {
        routedServerIds.push(message.serverId);
        send(socket, {
          type: "hosts.route.open.response",
          payload: { requestId: message.requestId, routeId: "route-1" },
        });
      }
      if (message?.type === "hosts.route.frame.request") {
        routedFrames.push(message.data);
        send(socket, {
          type: "hosts.route.frame",
          payload: { subscriptionId: message.routeId, data: `echo:${message.data}`, binary: false },
        });
      }
    });
  });
  return {
    listen: new URL(server.url).host,
    hellos,
    routedServerIds,
    routedFrames,
    live: () => sockets.filter((socket) => socket.readyState === WebSocket.OPEN).length,
  };
}

test.each([
  ["the origin password", null, { kind: "password", password: "origin-secret" }],
  ["a local origin's credential", "local-token", { kind: "localCredential", token: "local-token" }],
])(
  "a routed spec opens a host channel through its origin authenticated with %s, and closing it releases the origin session",
  async (_name, localToken, auth) => {
    const origin = await fakeOriginDaemon();
    const askedListens: string[] = [];
    const transport = createHostTransportFactory(
      {
        via: `tcp://${origin.listen}`,
        serverId: "srv-destination",
        originPassword: "origin-secret",
      },
      undefined,
      {
        localCredential: (listen) => {
          askedListens.push(listen);
          return localToken;
        },
      },
    )({ url: "ws://host-connector/ws" });
    cleanup.push(async () => transport.close());
    const received: unknown[] = [];
    transport.onMessage((data) => received.push(data));
    const closed = new Promise<void>((resolve) => transport.onClose(() => resolve()));
    await new Promise<void>((resolve) => transport.onOpen(resolve));

    expect(askedListens).toEqual([origin.listen]);
    expect(origin.hellos).toMatchObject([{ auth }]);
    expect(origin.routedServerIds).toEqual(["srv-destination"]);
    await transport.send("tunnel_hello");
    await expect.poll(() => received).toEqual(["echo:tunnel_hello"]);
    expect(origin.routedFrames).toEqual(["tunnel_hello"]);

    transport.close();
    await closed;
    await expect.poll(() => origin.live()).toBe(0);
  },
);

test("a routed spec whose origin is unreachable reports an error and closes", async () => {
  const server = await endpoint();
  const listen = new URL(server.url).host;
  await new Promise<void>((resolve) => server.wss.close(() => resolve()));
  for (const close of cleanup.splice(0).toReversed()) await close();
  const transport = createHostTransportFactory(
    { via: listen, serverId: "srv-destination" },
    undefined,
    {
      connectTimeoutMs: 2_000,
    },
  )({ url: "ws://host-connector/ws" });
  const errors: unknown[] = [];
  transport.onError((error) => errors.push(error));
  await new Promise<void>((resolve) => transport.onClose(() => resolve()));
  expect(errors).toHaveLength(1);
  expect(() => transport.send("x")).toThrow("Host transport is unavailable");
});
