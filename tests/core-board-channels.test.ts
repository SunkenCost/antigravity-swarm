import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SwarmEngine } from "../src/core/engine.js";
import { SwarmError } from "../src/core/types.js";

function makeTempEngine(): { engine: SwarmEngine; dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-core-"));
  const engine = new SwarmEngine({ dataDir: dir, defaultModel: "local-deterministic" });
  return {
    engine,
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("SwarmEngine core board, channels, mentions, wait/wake, fork & ownership", () => {
  it("handles worker add (single, n, tasks), name validation, retired names, and ownership rules", () => {
    const { engine, cleanup } = makeTempEngine();
    try {
      const roster = engine.createSwarm({ title: "Core Test" });
      const sid = roster.swarm_id;

      assert.throws(
        () => engine.dispatchSwarm(sid, "coordinator", { action: "add", name: "all", brief: "bad" }),
        (e: unknown) => e instanceof SwarmError && e.code === "INVALID_NAME",
      );
      assert.throws(
        () => engine.dispatchSwarm(sid, "coordinator", { action: "add", name: "coordinator-2", brief: "bad" }),
        (e: unknown) => e instanceof SwarmError && e.code === "INVALID_NAME",
      );

      const add1 = engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "alpha",
        brief: "Own alpha module",
      });
      assert.equal(add1.ok, true);

      const addGroup = engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "shard",
        tasks: ["slice A", "slice B"],
        brief: "Process slices",
      });
      assert.equal((addGroup.added as unknown[]).length, 2);

      const addHelper = engine.dispatchSwarm(sid, "alpha", {
        action: "add",
        name: "alpha-helper",
        brief: "Help alpha",
      });
      assert.equal(addHelper.ok, true);

      assert.throws(
        () => engine.dispatchSwarm(sid, "shard-1", { action: "kill", name: "alpha-helper" }),
        (e: unknown) => e instanceof SwarmError && e.code === "FORBIDDEN",
      );
      assert.throws(
        () => engine.dispatchSwarm(sid, "alpha", { action: "title", title: "Hijack" }),
        (e: unknown) => e instanceof SwarmError && e.code === "FORBIDDEN",
      );
      assert.throws(
        () => engine.dispatchSwarm(sid, "coordinator", { action: "kill", name: "coordinator" }),
        (e: unknown) => e instanceof SwarmError && e.code === "FORBIDDEN",
      );

      const killAlpha = engine.dispatchSwarm(sid, "coordinator", { action: "kill", name: "alpha" });
      assert.deepEqual(killAlpha.killed, ["alpha"]);
      assert.deepEqual(killAlpha.orphaned_helpers, ["alpha-helper"]);

      assert.throws(
        () => engine.dispatchSwarm(sid, "coordinator", { action: "add", name: "alpha", brief: "reuse" }),
        (e: unknown) => e instanceof SwarmError && e.code === "NAME_RETIRED",
      );

      const titleRes = engine.dispatchSwarm(sid, "coordinator", { action: "title", title: "Renamed Swarm" });
      assert.equal(titleRes.title, "Renamed Swarm");
    } finally {
      cleanup();
    }
  });

  it("enforces mention parsing, code-span isolation, idempotent request_id, and historical channel visibility", () => {
    const { engine, cleanup } = makeTempEngine();
    try {
      const sid = engine.createSwarm({ title: "Channels & Mentions" }).swarm_id;
      engine.dispatchSwarm(sid, "coordinator", {
        action: "channel",
        op: "create",
        channel: "backend",
        topic: "API work",
      });
      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "dev",
        brief: "Backend dev",
      });
      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "qa",
        n: 2,
        brief: "QA squad",
      });

      assert.throws(
        () => engine.dispatchPostMessage(sid, "coordinator", { text: "Hello @#main" }),
        (e: unknown) => e instanceof SwarmError && e.code === "INVALID_MENTION",
      );

      const pBefore = engine.dispatchPostMessage(sid, "coordinator", {
        channel: "backend",
        text: "Before dev joined; mentioning `@dev` in backticks should not ping",
      });
      assert.deepEqual(pBefore.mentions, []);

      engine.dispatchSwarm(sid, "coordinator", {
        action: "channel",
        op: "subscribe",
        channel: "backend",
        name: "dev",
      });

      const pDuring = engine.dispatchPostMessage(sid, "coordinator", {
        channel: "backend",
        text: "@#backend Please review #1",
        request_id: "req-123",
      });
      const pDup = engine.dispatchPostMessage(sid, "coordinator", {
        channel: "backend",
        text: "@#backend Please review #1",
        request_id: "req-123",
      });
      assert.equal(pDup.seq, pDuring.seq);
      assert.equal(pDup.duplicate, true);

      engine.dispatchSwarm(sid, "coordinator", {
        action: "channel",
        op: "unsubscribe",
        channel: "backend",
        name: "dev",
      });

      const pAfter = engine.dispatchPostMessage(sid, "coordinator", {
        channel: "backend",
        text: "After dev left backend",
      });

      const devRead = engine.dispatchReadBoard(sid, "dev", { since: 0, limit: 50 });
      const devSeqs = (devRead.messages as Array<{ seq: number }>).map((m) => m.seq);
      assert.ok(!devSeqs.includes(pBefore.seq as number), "dev should not see backend post before subscribe");
      assert.ok(devSeqs.includes(pDuring.seq as number), "dev should see backend post while subscribed");
      assert.ok(!devSeqs.includes(pAfter.seq as number), "dev should not see backend post after unsubscribe");

      const groupPing = engine.dispatchPostMessage(sid, "coordinator", {
        channel: "main",
        text: "@qa [done] check prefix matching",
      });
      assert.deepEqual((groupPing.mentions as string[]).sort(), ["qa-1", "qa-2"]);
      assert.equal(groupPing.done, true);

      engine.dispatchSwarm(sid, "coordinator", {
        action: "channel",
        op: "archive",
        channel: "backend",
      });
      assert.throws(
        () => engine.dispatchPostMessage(sid, "coordinator", { channel: "backend", text: "nope" }),
        (e: unknown) => e instanceof SwarmError && e.code === "CHANNEL_ARCHIVED",
      );

      const statusBoard = engine.dispatchReadBoard(sid, "coordinator", { status: true });
      assert.ok(Array.isArray(statusBoard.members));
      assert.equal((statusBoard.members as unknown[]).length, 4);
    } finally {
      cleanup();
    }
  });

  it("supports event-driven async swarm_wait wakeups, park_guard, and conversation fork", async () => {
    const { engine, cleanup } = makeTempEngine();
    try {
      const sid = engine.createSwarm({ title: "Wake & Fork" }).swarm_id;
      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "worker-a",
        brief: "Work A",
      });
      engine.store.appendConversationStep(sid, engine.ensureSwarm(sid).members["worker-a"].conversation_id, {
        ts: new Date().toISOString(),
        role: "assistant",
        content: "Important discovery from worker-a",
      });

      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "worker-b",
        fork: "worker-a",
        brief: "Continue from A",
      });
      const bConv = engine.store.readConversation(
        sid,
        engine.ensureSwarm(sid).members["worker-b"].conversation_id,
      );
      assert.ok(
        bConv.some((s) => s.content.includes("Important discovery from worker-a")),
        "forked worker must inherit source conversation",
      );

      const headBefore = engine.store.readBoard(sid).at(-1)!.seq;
      const waitPromise = engine.dispatchSwarmWait(
        sid,
        "worker-a",
        { since: headBefore, mentions_only: true },
        { block: true, timeoutMs: 2000 },
      );

      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.wake.pendingCount(sid, "worker-a"), 1);

      engine.dispatchPostMessage(sid, "coordinator", {
        text: "Unrelated post for @worker-b only",
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(engine.wake.pendingCount(sid, "worker-a"), 1);

      const ping = engine.dispatchPostMessage(sid, "coordinator", {
        text: "@worker-a please wake up",
      });
      const wakeResult = await waitPromise;
      assert.equal(wakeResult.woke, true);
      assert.equal(wakeResult.reason, "mention");
      assert.equal(wakeResult.seq, ping.seq);

      const guard1 = engine.runParkGuard(sid, "worker-a");
      assert.equal(guard1.blocked, true);
      const guard2 = engine.runParkGuard(sid, "worker-a");
      assert.equal(guard2.blocked, false);
    } finally {
      cleanup();
    }
  });
});
