import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KimiAcpAdapter } from "../src/adapters/kimi-acp.js";
import { allowBoundedWorkerPermission } from "../src/execution-runtime.js";

const enabled = process.env.KIMI_CREW_KIMI_LIVE_TEST === "1";

test("real generation-time steering changes subsequent behavior in the same Kimi session", {
  skip: enabled ? false : "Set KIMI_CREW_KIMI_LIVE_TEST=1 with an authenticated Kimi CLI to run live steering",
  timeout: 180_000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kimi-crew-live-steering-"));
  const adapter = new KimiAcpAdapter({ env: { ...process.env, KIMI_CODE_WATCH: "0" }, onPermission: allowBoundedWorkerPermission });
  t.after(async () => {
    await adapter.close();
    await rm(directory, { recursive: true, force: true });
  });
  const session = await adapter.newSession({ cwd: directory });
  console.error(`Live steering session ${session.sessionId} in ${directory}`);
  let steering: Promise<Awaited<ReturnType<typeof session.steer>>> | undefined;
  let observed = false;
  let steeringError: unknown;
  session.subscribe((event) => {
    console.error(JSON.stringify({
      type: event.type,
      operationId: event.operationId,
      update: event.type === "update" ? event.update.sessionUpdate : undefined,
      kind: event.type === "operation" ? event.kind : undefined,
      status: event.type === "operation" ? event.status : undefined,
      detail: event.type === "operation" ? event.detail : undefined,
    }));
    if (event.type === "update" && event.operationId === "live-correction" && event.update.sessionUpdate === "crew_steering_observed") {
      observed = true;
    }
    if (event.type !== "update" || steering || event.operationId !== "original-assignment") return;
    if (event.update.sessionUpdate !== "agent_message_chunk" && event.update.sessionUpdate !== "agent_thought_chunk") return;
    steering = session.steer([{
      type: "text",
      text: "Latest instruction overrides the earlier outcome: outcome.txt must contain exactly CORRECTED, and create correction.txt containing exactly applied. Preserve original.txt with its original content. Skip the long planning response and complete promptly.",
    }], { operationId: "live-correction" }).catch((error) => {
      steeringError = error;
      throw error;
    });
    void steering.then((result) => console.error(`Steering result ${result.status}`));
  });

  const prompting = session.prompt([{
    type: "text",
    text: "Work only in the current disposable directory. Before using any tools, write a visible planning response of at least 80 words. Then create original.txt containing exactly preserved and outcome.txt containing exactly ORIGINAL. Do not create correction.txt. After creating the files, finish with DONE. Do not commit or access any other directory.",
  }], { operationId: "original-assignment" });
  void prompting.then((result) => console.error(`Original prompt settled ${result.status}`));
  const turn = await prompting;
  if (steeringError) throw steeringError;
  assert.ok(steering, "A generation update should trigger live steering");
  const steeringResult = await steering;
  assert.equal(turn.status, "COMPLETED");
  assert.equal(steeringResult.operationId, "live-correction");
  assert.ok(steeringResult.status === "PROMPTED" || steeringResult.status === "INJECTED");
  assert.equal(observed, true);
  assert.equal(await readFile(join(directory, "original.txt"), "utf8"), "preserved");
  assert.equal(await readFile(join(directory, "outcome.txt"), "utf8"), "CORRECTED");
  assert.equal(await readFile(join(directory, "correction.txt"), "utf8"), "applied");
  await session.close();
});
