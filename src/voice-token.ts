import { AccessToken, RoomAgentDispatch, RoomConfiguration } from "livekit-server-sdk";

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 900;

export interface VoiceTokenServiceOptions {
  apiKey: string;
  apiSecret: string;
  allowedRoomPrefix: string;
  ttlSeconds?: number;
  agentName?: string;
  now?: () => number;
}

export interface CreateVoiceTokenInput {
  roomName: string;
  userIdentity: string;
  taskId?: string;
  actor?: string;
  name?: string;
}

export interface VoiceToken {
  token: string;
  expiresAt: string;
  ttlSeconds: number;
}

export class VoiceTokenService {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly allowedRoomPrefix: string;
  private readonly ttlSeconds: number;
  private readonly agentName: string | undefined;
  private readonly now: () => number;

  constructor(options: VoiceTokenServiceOptions) {
    this.apiKey = required(options.apiKey, "apiKey");
    this.apiSecret = required(options.apiSecret, "apiSecret");
    this.allowedRoomPrefix = required(options.allowedRoomPrefix, "allowedRoomPrefix");
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    if (!Number.isInteger(this.ttlSeconds) || this.ttlSeconds <= 0 || this.ttlSeconds > MAX_TTL_SECONDS) {
      throw new Error(`ttlSeconds must be an integer between 1 and ${MAX_TTL_SECONDS}`);
    }
    const agentName = options.agentName?.trim();
    if (options.agentName !== undefined && !agentName) {
      throw new Error("agentName must not be empty");
    }
    this.agentName = agentName;
    this.now = options.now ?? Date.now;
  }

  async createToken(input: CreateVoiceTokenInput): Promise<VoiceToken> {
    const roomName = required(input.roomName, "roomName");
    const userIdentity = required(input.userIdentity, "userIdentity");
    const taskId = input.taskId === undefined ? undefined : required(input.taskId, "taskId");
    if (!roomName.startsWith(this.allowedRoomPrefix)) {
      throw new Error(`roomName must start with the configured allowed room prefix`);
    }
    const actor = input.actor === undefined ? userIdentity : required(input.actor, "actor");
    const name = input.name === undefined ? undefined : required(input.name, "name");
    const metadata = JSON.stringify({
      ...(taskId === undefined ? {} : { taskId }),
      userIdentity,
      actor,
    });
    const accessToken = new AccessToken(this.apiKey, this.apiSecret, {
      identity: userIdentity,
      ttl: this.ttlSeconds,
      metadata,
      ...(name === undefined ? {} : { name }),
    });
    accessToken.addGrant({
      room: roomName,
      roomJoin: true,
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
    });
    if (this.agentName !== undefined) {
      accessToken.roomConfig = new RoomConfiguration({
        agents: [new RoomAgentDispatch({ agentName: this.agentName, metadata })],
      });
    }

    return {
      token: await accessToken.toJwt(),
      expiresAt: new Date(this.now() + this.ttlSeconds * 1_000).toISOString(),
      ttlSeconds: this.ttlSeconds,
    };
  }
}

function required(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${field} is required`);
  }
  return trimmed;
}
