import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
} from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  NetworkTunnelCloseReason,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
import {
  WSOutboundMessageSchema,
  WSTunnelHandshakeResponseSchema,
  type WSOutboundMessage,
  type WSTunnelHandshakeResponse,
} from "./messages.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/index.js";

const TEST_TIMEOUT_MS = 30_000;

interface TunnelClientHandle {
  ready: Extract<WSTunnelHandshakeResponse, { type: "tunnel_ready" }>;
  receivedTextAfterReady: string[];
  sendFrame: (frame: NetworkTunnelFrame) => Promise<void>;
  waitForFrame: (
    predicate: (frame: DecodedNetworkTunnelFrame) => boolean,
  ) => Promise<DecodedNetworkTunnelFrame>;
  collectStreamBytesUntilHalfClose: (streamId: number) => Promise<Buffer>;
  close: () => void;
}

let daemon: TestPaseoDaemon | undefined;
const httpServers: HttpServer[] = [];
const tcpServers: TcpServer[] = [];
const wsServers: WebSocketServer[] = [];
const openWebSockets: WebSocket[] = [];
const daemonClients: DaemonClient[] = [];

afterEach(async () => {
  for (const client of daemonClients.splice(0)) {
    await client.close().catch(() => undefined);
  }
  for (const ws of openWebSockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  await daemon?.close();
  daemon = undefined;
  await Promise.all([
    ...httpServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
    ...tcpServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
    ...wsServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  ]);
});

async function startLocalHttpTarget(): Promise<{ port: number }> {
  const server = createHttpServer((req, res) => {
    if (req.url === "/hello") {
      res.writeHead(200, { "content-type": "text/plain", connection: "close" });
      res.end("hello from remote daemon target");
      return;
    }
    res.writeHead(404, { connection: "close" });
    res.end("not found");
  });
  httpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { port: (server.address() as AddressInfo).port };
}

async function startLocalHalfCloseTcpTarget(): Promise<{ port: number }> {
  const server = createTcpServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("end", () => {
      const full = Buffer.concat(chunks);
      // Stream response in two chunks to prove streaming + half-close ordering.
      socket.write(Buffer.from("ACK:"));
      setTimeout(() => {
        socket.end(full);
      }, 15);
    });
  });
  tcpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { port: (server.address() as AddressInfo).port };
}

async function connectDirectDaemonClient(port: number, clientId: string): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId,
    webSocketFactory: (url) => {
      const ws = new WebSocket(url);
      openWebSockets.push(ws);
      return ws as unknown as NonNullable<
        ConstructorParameters<typeof DaemonClient>[0]["webSocketFactory"]
      > extends (u: string) => infer R
        ? R
        : never;
    },
  });
  daemonClients.push(client);
  await client.connect();
  return client;
}

async function openDirectTunnel(port: number, ticket: string): Promise<TunnelClientHandle> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  openWebSockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });

  const frames: DecodedNetworkTunnelFrame[] = [];
  const receivedTextAfterReady: string[] = [];
  const waiters: Array<{
    predicate: (frame: DecodedNetworkTunnelFrame) => boolean;
    resolve: (frame: DecodedNetworkTunnelFrame) => void;
  }> = [];

  let readyResolved = false;
  let resolveHandshake!: (msg: WSTunnelHandshakeResponse) => void;
  const handshakePromise = new Promise<WSTunnelHandshakeResponse>((resolve) => {
    resolveHandshake = resolve;
  });

  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      if (!readyResolved) {
        readyResolved = true;
        resolveHandshake(WSTunnelHandshakeResponseSchema.parse(JSON.parse(text)));
      } else {
        receivedTextAfterReady.push(text);
      }
      return;
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    const decoded = decodeNetworkTunnelFrame(
      new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    );
    frames.push(decoded);
    for (let i = 0; i < waiters.length; i += 1) {
      const waiter = waiters[i]!;
      if (waiter.predicate(decoded)) {
        waiters.splice(i, 1);
        waiter.resolve(decoded);
        break;
      }
    }
  });

  ws.send(JSON.stringify({ type: "tunnel_hello", ticket }));
  const handshake = await handshakePromise;
  if (handshake.type !== "tunnel_ready") {
    throw new Error(`Expected tunnel_ready, got ${handshake.type}: ${handshake.code}`);
  }

  return createTunnelHandle({
    ready: handshake,
    frames,
    waiters,
    receivedTextAfterReady,
    sendBinary: async (bytes) => {
      await new Promise<void>((resolve, reject) => {
        ws.send(bytes, (err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
    close: () => ws.close(),
  });
}

function createTunnelHandle(params: {
  ready: Extract<WSTunnelHandshakeResponse, { type: "tunnel_ready" }>;
  frames: DecodedNetworkTunnelFrame[];
  waiters: Array<{
    predicate: (frame: DecodedNetworkTunnelFrame) => boolean;
    resolve: (frame: DecodedNetworkTunnelFrame) => void;
  }>;
  receivedTextAfterReady: string[];
  sendBinary: (bytes: Uint8Array) => Promise<void>;
  close: () => void;
}): TunnelClientHandle {
  const waitForFrame = (predicate: (frame: DecodedNetworkTunnelFrame) => boolean) => {
    const existing = params.frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<DecodedNetworkTunnelFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for tunnel frame"));
      }, 10_000);
      params.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });
  };

  return {
    ready: params.ready,
    receivedTextAfterReady: params.receivedTextAfterReady,
    sendFrame: (frame) => params.sendBinary(encodeNetworkTunnelFrame(frame)),
    waitForFrame,
    collectStreamBytesUntilHalfClose: async (streamId: number) => {
      await waitForFrame(
        (frame) =>
          (frame.type === "half_close" || frame.type === "close") && frame.streamId === streamId,
      );
      return Buffer.concat(
        params.frames
          .filter(
            (frame): frame is Extract<DecodedNetworkTunnelFrame, { type: "data" }> =>
              frame.type === "data" && frame.streamId === streamId,
          )
          .map((frame) => Buffer.from(frame.data)),
      );
    },
    close: params.close,
  };
}

describe("WebSocketServer network tunnel E2E", () => {
  test(
    "direct secondary WS tunnels HTTP + streaming TCP half-close, blocks replay & SSRF, and receives zero control broadcasts",
    async () => {
      const httpTarget = await startLocalHttpTarget();
      const tcpTarget = await startLocalHalfCloseTcpTarget();
      daemon = await createTestPaseoDaemon();

      const control = await connectDirectDaemonClient(daemon.port, "tunnel-control-client");
      expect(control.getLastServerInfoMessage()?.features?.networkTunnel).toBe(true);

      const ticketResult = await control.createNetworkTunnelTicket();
      expect(ticketResult.ticket.length).toBeGreaterThanOrEqual(32);
      expect(ticketResult.expiresAtMs).toBeGreaterThan(Date.now());

      const tunnel = await openDirectTunnel(daemon.port, ticketResult.ticket);
      expect(tunnel.ready).toEqual({
        type: "tunnel_ready",
        maxFramePayloadBytes: 64 * 1024,
        initialStreamWindowBytes: 512 * 1024,
        initialConnectionWindowBytes: 4 * 1024 * 1024,
      });

      // Stream 1: real HTTP/1.1 request to local HTTP server
      await tunnel.sendFrame({
        type: "open",
        streamId: 1,
        host: "127.0.0.1",
        port: httpTarget.port,
      });
      await tunnel.waitForFrame((f) => f.type === "opened" && f.streamId === 1);
      await tunnel.sendFrame({
        type: "data",
        streamId: 1,
        data: new TextEncoder().encode(
          "GET /hello HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        ),
      });
      const httpResponse = (await tunnel.collectStreamBytesUntilHalfClose(1)).toString("utf8");
      expect(httpResponse).toContain("HTTP/1.1 200 OK");
      expect(httpResponse).toContain("hello from remote daemon target");

      // Stream 2: streaming TCP + half-close
      await tunnel.sendFrame({
        type: "open",
        streamId: 2,
        host: "localhost",
        port: tcpTarget.port,
      });
      await tunnel.waitForFrame((f) => f.type === "opened" && f.streamId === 2);
      await tunnel.sendFrame({
        type: "data",
        streamId: 2,
        data: new TextEncoder().encode("part1-"),
      });
      await tunnel.sendFrame({
        type: "data",
        streamId: 2,
        data: new TextEncoder().encode("part2"),
      });
      await tunnel.sendFrame({ type: "half_close", streamId: 2 });
      const tcpResponse = (await tunnel.collectStreamBytesUntilHalfClose(2)).toString("utf8");
      expect(tcpResponse).toBe("ACK:part1-part2");

      // Stream 3 & 4: cloud metadata endpoints must be rejected
      await tunnel.sendFrame({ type: "open", streamId: 3, host: "169.254.169.254", port: 80 });
      const blockedIp = await tunnel.waitForFrame((f) => f.type === "close" && f.streamId === 3);
      expect(blockedIp.type === "close" && blockedIp.reason).toBe(
        NetworkTunnelCloseReason.PolicyDenied,
      );

      await tunnel.sendFrame({
        type: "open",
        streamId: 4,
        host: "metadata.google.internal",
        port: 80,
      });
      const blockedHost = await tunnel.waitForFrame((f) => f.type === "close" && f.streamId === 4);
      expect(blockedHost.type === "close" && blockedHost.reason).toBe(
        NetworkTunnelCloseReason.PolicyDenied,
      );

      // Replay of the already-used ticket must fail closed with tunnel_error + 4401
      const replayWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      openWebSockets.push(replayWs);
      await new Promise<void>((resolve, reject) => {
        replayWs.once("open", resolve);
        replayWs.once("error", reject);
      });
      const replayOutcome = new Promise<{ error: WSTunnelHandshakeResponse; closeCode: number }>(
        (resolve, reject) => {
          let errorMsg: WSTunnelHandshakeResponse | null = null;
          replayWs.on("message", (data, isBinary) => {
            if (isBinary) return;
            errorMsg = WSTunnelHandshakeResponseSchema.parse(JSON.parse(data.toString()));
          });
          replayWs.once("close", (code) => {
            if (!errorMsg) {
              reject(new Error(`Replay closed (${code}) without tunnel_error`));
              return;
            }
            resolve({ error: errorMsg, closeCode: code });
          });
        },
      );
      replayWs.send(JSON.stringify({ type: "tunnel_hello", ticket: ticketResult.ticket }));
      const replay = await replayOutcome;
      expect(replay.error).toEqual({
        type: "tunnel_error",
        code: "invalid_ticket",
        message: expect.any(String),
      });
      expect(replay.closeCode).toBe(4401);

      // Trigger a daemon-wide config broadcast and confirm a control observer receives it
      // while the tunnel WS receives ZERO control broadcasts.
      const broadcastObserver = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      openWebSockets.push(broadcastObserver);
      await new Promise<void>((resolve, reject) => {
        broadcastObserver.once("open", resolve);
        broadcastObserver.once("error", reject);
      });
      const observerReceivedConfigBroadcast = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for daemon_config_changed broadcast")),
          5_000,
        );
        broadcastObserver.on("message", (data, isBinary) => {
          if (isBinary) return;
          const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
          if (
            parsed.success &&
            parsed.data.type === "session" &&
            parsed.data.message.type === "status" &&
            parsed.data.message.payload.status === "daemon_config_changed"
          ) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for observer hello")),
          5_000,
        );
        const onMsg = (data: RawData, isBinary: boolean) => {
          if (isBinary) return;
          const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
          if (
            parsed.success &&
            parsed.data.type === "session" &&
            parsed.data.message.type === "status" &&
            parsed.data.message.payload.status === "server_info"
          ) {
            clearTimeout(timer);
            broadcastObserver.off("message", onMsg);
            resolve();
          }
        };
        broadcastObserver.on("message", onMsg);
        broadcastObserver.send(
          JSON.stringify({
            type: "hello",
            clientId: "broadcast-observer-client",
            clientType: "browser",
            protocolVersion: 1,
          }),
        );
      });

      await control.patchDaemonConfig({ resumeOnStartup: true });
      await observerReceivedConfigBroadcast;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(tunnel.receivedTextAfterReady).toEqual([]);

      tunnel.close();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "denies network.tunnel.create_ticket.request when principal lacks workspace.write permission",
    async () => {
      daemon = await createTestPaseoDaemon();

      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
      openWebSockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });

      const sendAndWait = (
        payload: unknown,
        matches: (msg: WSOutboundMessage) => boolean,
      ): Promise<WSOutboundMessage> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Timed out waiting for WS reply")),
            5_000,
          );
          const onMsg = (data: RawData, isBinary: boolean) => {
            if (isBinary) return;
            const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
            if (!parsed.success || !matches(parsed.data)) return;
            clearTimeout(timer);
            ws.off("message", onMsg);
            resolve(parsed.data);
          };
          ws.on("message", onMsg);
          ws.send(JSON.stringify(payload));
        });

      // Attenuate session permissions to read-only (no workspace.write).
      await sendAndWait(
        {
          type: "hello",
          clientId: "read-only-client",
          clientType: "browser",
          protocolVersion: 1,
          sessionPermissions: ["daemon.read", "workspace.read"],
        },
        (msg) =>
          msg.type === "session" &&
          msg.message.type === "status" &&
          msg.message.payload.status === "server_info",
      );

      const denied = await sendAndWait(
        {
          type: "session",
          message: {
            type: "network.tunnel.create_ticket.request",
            requestId: "req-denied-ticket",
          },
        },
        (msg) =>
          msg.type === "session" &&
          msg.message.type === "rpc_error" &&
          msg.message.payload.requestId === "req-denied-ticket",
      );

      expect(denied).toMatchObject({
        type: "session",
        message: {
          type: "rpc_error",
          payload: {
            requestId: "req-denied-ticket",
            requestType: "network.tunnel.create_ticket.request",
            code: "access_denied",
          },
        },
      });
    },
    TEST_TIMEOUT_MS,
  );
});
