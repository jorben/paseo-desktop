export type {
  DaemonTransport,
  DaemonTransportFactory,
  TransportLogger,
  WebSocketFactory,
  WebSocketLike,
} from "./daemon-client-transport-types.js";
export {
  decodeMessageData,
  describeTransportClose,
  describeTransportError,
  encodeUtf8String,
  extractRelayMessage,
  normalizeTransportPayload,
  safeRandomId,
} from "./daemon-client-transport-utils.js";
// Fork: the relay E2EE transport is removed with remote device control.
export { describeEndpointSecurityClose } from "./daemon-client-relay-utils.js";
export {
  bindWsHandler,
  createWebSocketTransportFactory,
  defaultWebSocketFactory,
} from "./daemon-client-websocket-transport.js";
