import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TokenVerifier } from "livekit-server-sdk";

import { VoiceTokenService } from "../src/voice-token.js";

const API_KEY = "test-key";
const API_SECRET = "test-secret-that-is-long-enough-for-signing";

describe("VoiceTokenService", () => {
  it("mints a short-lived room token with task and user metadata", async () => {
    const service = new VoiceTokenService({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      allowedRoomPrefix: "kimi-crew-",
      ttlSeconds: 120,
      now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    });

    const result = await service.createToken({
      roomName: "kimi-crew-task-1",
      userIdentity: "user-1",
      taskId: "task-1",
      actor: "voice-user-1",
      name: "Voice User",
    });
    const claims = await new TokenVerifier(API_KEY, API_SECRET).verify(result.token);

    assert.equal(result.ttlSeconds, 120);
    assert.equal(result.expiresAt, "2026-01-01T00:02:00.000Z");
    assert.equal(claims.sub, "user-1");
    assert.equal(claims.name, "Voice User");
    assert.deepEqual(claims.video, {
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      room: "kimi-crew-task-1",
    });
    assert.deepEqual(JSON.parse(claims.metadata!), {
      taskId: "task-1",
      userIdentity: "user-1",
      actor: "voice-user-1",
    });
    assert.equal(claims.exp! - claims.nbf!, 120);
    assert.equal(claims.roomConfig, undefined);
  });

  it("omits task metadata for new spoken intake", async () => {
    const service = new VoiceTokenService({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      allowedRoomPrefix: "kimi-crew-",
      agentName: "kimi-crew-voice",
    });

    const result = await service.createToken({
      roomName: "kimi-crew-new-intake",
      userIdentity: "user-new",
    });
    const claims = await new TokenVerifier(API_KEY, API_SECRET).verify(result.token);

    assert.deepEqual(JSON.parse(claims.metadata!), {
      userIdentity: "user-new",
      actor: "user-new",
    });
    assert.deepEqual(JSON.parse(claims.roomConfig!.agents[0]!.metadata), {
      userIdentity: "user-new",
      actor: "user-new",
    });
  });

  it("adds explicit agent dispatch when an agent name is configured", async () => {
    const service = new VoiceTokenService({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      allowedRoomPrefix: "crew:",
      agentName: "kimi-crew-voice",
    });
    const result = await service.createToken({
      roomName: "crew:task-2",
      userIdentity: "user-2",
      taskId: "task-2",
    });
    const claims = await new TokenVerifier(API_KEY, API_SECRET).verify(result.token);

    assert.equal(claims.roomConfig?.agents.length, 1);
    assert.equal(claims.roomConfig?.agents[0]?.agentName, "kimi-crew-voice");
    assert.deepEqual(JSON.parse(claims.roomConfig!.agents[0]!.metadata), {
      taskId: "task-2",
      userIdentity: "user-2",
      actor: "user-2",
    });
  });

  it("rejects rooms outside the configured prefix and invalid inputs", async () => {
    const service = new VoiceTokenService({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      allowedRoomPrefix: "crew-",
    });

    await assert.rejects(
      service.createToken({ roomName: "other-room", userIdentity: "user", taskId: "task" }),
      /allowed room prefix/,
    );
    await assert.rejects(
      service.createToken({ roomName: "crew-room", userIdentity: " ", taskId: "task" }),
      /userIdentity is required/,
    );
    await assert.rejects(
      service.createToken({ roomName: "crew-room", userIdentity: "user", taskId: "" }),
      /taskId is required/,
    );
    assert.throws(() => new VoiceTokenService({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      allowedRoomPrefix: "crew-",
      ttlSeconds: 901,
    }), /ttlSeconds/);
  });
});
