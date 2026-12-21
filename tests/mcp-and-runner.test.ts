import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { SwarmEngine } from "../src/core/engine.js";
import { McpStdioServer } from "../src/mcp/stdio-server.js";
import {
  LocalDeterministicProvider,
  QuotaExhaustedError,
  type ModelProvider,
} from "../src/runner/providers.js";
import { WorkerRunner } from "../src/runner/worker-runner.js";

describe("MCP stdio JSON-RPC 2.0 server, WorkerRunner & CLI", () => {
  it("handles initialize, tools/list, and tools/call over JSON-RPC stdio", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-mcp-"));
    try {
      const engine = new SwarmEngine({ dataDir });
      const sid = engine.createSwarm({ title: "MCP Test" }).swarm_id;

      const input = new PassThrough();
      const output = new PassThrough();
      const responses: Array<Record<string, unknown>> = [];
      let buf = "";
      output.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      });

      const mcp = new McpStdioServer({
        engine,
        swarmId: sid,
        agent: "coordinator",
        input,
        output,
        waitTimeoutMs: 500,
      });
      mcp.start();

      await mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
      await mcp.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
      await mcp.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "swarm", arguments: { action: "add", name: "mcp-worker", brief: "Hello from MCP" } },
        }),
      );
      await mcp.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "read_board", arguments: { since: 0 } },
        }),
      );

      mcp.stop();

      assert.equal(responses.length, 4);
      const initRes = responses[0].result as { serverInfo: { name: string } };
      assert.equal(initRes.serverInfo.name, "antigravity-swarm");

      const listRes = responses[1].result as { tools: Array<{ name: string }> };
      assert.deepEqual(
        listRes.tools.map((t) => t.name),
        ["swarm", "post_message", "read_board", "swarm_wait"],
      );

      const addRes = JSON.parse(
        ((responses[2].result as { content: Array<{ text: string }> }).content[0]).text,
      ) as { ok: boolean; added: Array<{ name: string }> };
      assert.equal(addRes.ok, true);
      assert.equal(addRes.added[0].name, "mcp-worker");

      const readRes = JSON.parse(
        ((responses[3].result as { content: Array<{ text: string }> }).content[0]).text,
      ) as { messages: Array<{ text: string }> };
      assert.equal(readRes.messages.length, 1);
      assert.ok(readRes.messages[0].text.includes("@mcp-worker Hello from MCP"));
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("runs LocalDeterministicProvider and handles QuotaExhaustedError -> model switch recovery", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-runner-"));
    try {
      const engine = new SwarmEngine({ dataDir });
      const sid = engine.createSwarm({ title: "Runner Test" }).swarm_id;
      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "auto-worker",
        model: "local-deterministic",
        brief: "Build parser",
      });

      const runner = new WorkerRunner(engine, { providers: [new LocalDeterministicProvider()] });
      const res = await runner.runTurn(sid, "auto-worker");
      assert.equal(res.parked, true);
      assert.equal(res.quotaPaused, false);

      const msgs = engine.store.readBoard(sid);
      assert.ok(msgs.some((m) => m.agent === "auto-worker" && m.text.includes("[done]")));

      const quotaProvider: ModelProvider = {
        id: "openai",
        listModels: async () => [],
        async *streamTurn() {
          throw new QuotaExhaustedError("429 RESOURCE_EXHAUSTED", 429);
        },
      };
      const quotaRunner = new WorkerRunner(engine, { providers: [quotaProvider] });
      engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "quota-worker",
        model: "gpt-4o",
        brief: "Hit quota",
      });

      const qRes = await quotaRunner.runTurn(sid, "quota-worker");
      assert.equal(qRes.quotaPaused, true);
      assert.equal(engine.ensureSwarm(sid).members["quota-worker"].quota_paused, true);

      engine.dispatchSwarm(sid, "coordinator", {
        action: "model",
        name: "quota-worker",
        model: "local-deterministic",
      });
      assert.equal(engine.ensureSwarm(sid).members["quota-worker"].quota_paused, false);
      assert.equal(engine.ensureSwarm(sid).members["quota-worker"].model, "local-deterministic");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("executes agswarm CLI init, demo, and status cleanly", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-cli-"));
    const cliPath = path.resolve("dist", "cli", "index.js");
    try {
      const demoOut = execFileSync(
        process.execPath,
        [cliPath, "demo", "--data-dir", dataDir],
        { encoding: "utf8", windowsHide: true },
      );
      const demo = JSON.parse(demoOut) as { ok: boolean; swarm_id: string; head: number };
      assert.equal(demo.ok, true);
      assert.ok(demo.head >= 8);

      const statusOut = execFileSync(
        process.execPath,
        [cliPath, "status", "--swarm", demo.swarm_id, "--data-dir", dataDir],
        { encoding: "utf8", windowsHide: true },
      );
      const status = JSON.parse(statusOut) as { swarm_id: string; members: unknown[] };
      assert.equal(status.swarm_id, demo.swarm_id);
      assert.equal(status.members.length, 4);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
