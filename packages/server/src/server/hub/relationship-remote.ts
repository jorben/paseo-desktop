// Fork: Paseo Hub is removed. The direct network implementation of this contract is deleted,
// so the daemon can never enroll with or open a socket to a Hub; only the contracts remain.
import type { WebSocketLike } from "../websocket-server.js";

export interface HubEnrollment {
  daemonId: string;
  idempotencyKey: string;
  hubOrigin: string;
  token: string;
  hostname: string;
  serverId: string;
  daemonPublicKey: string;
  credentialVerifier: string;
  permissions: string[];
}

export interface HubEnrollmentResult {
  daemonId: string;
  permissions: string[];
  webSocketUrl: string;
}

export interface HubPermissionUpdate {
  daemonId: string;
  hubOrigin: string;
  credential: string;
  permissions: string[];
}

export interface HubRevocation {
  daemonId: string;
  hubOrigin: string;
  credential: string;
}

export interface HubSocketCredentials {
  daemonId: string;
  webSocketUrl: string;
  credential: string;
}

export interface HubSocketEvents {
  connected(socket: WebSocketLike, sessionProtocol: "legacy" | "session-v1"): void;
  rejected(statusCode: 401 | 403): void;
  closed(code: number, reason?: string): void;
  failed(error: Error): void;
}

export interface HubSocketConnection {
  close(): void;
}

export interface HubRelationshipRemote {
  enroll(input: HubEnrollment): Promise<HubEnrollmentResult>;
  updatePermissions(input: HubPermissionUpdate): Promise<{ permissions: string[] }>;
  revoke(input: HubRevocation): Promise<void>;
  openSocket(input: HubSocketCredentials, events: HubSocketEvents): HubSocketConnection;
}

export class HubEnrollmentRejectedError extends Error {
  constructor(readonly statusCode: number) {
    super(`Hub enrollment failed (${statusCode})`);
    this.name = "HubEnrollmentRejectedError";
  }
}
