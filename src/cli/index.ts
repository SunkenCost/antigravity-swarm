#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SwarmEngine } from "../core/engine.js";
import { SwarmError, type WorkspaceMode } from "../core/types.js";
import { SwarmHttpServer } from "../server/http-server.js";
import { McpStdioServer } from "../mcp/stdio-server.js";
import { runDemoScenario } from "../runner/demo.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_DATA_DIR = path.join(os.homedir(), ".antigravity-swarm");
const DEFAULT_WEB_DIR = path.join(PACKAGE_ROOT, "web");

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

function printHelp(): void {
  console.log(`agswarm — Standalone Antigravity Swarm CLI

Usage:
  agswarm init [--title "..."] [--workspace .] [--swarm <id>] [--model <id>]
  agswarm create [--title "..."] [--workspace .] [--swarm <id>]
  agswarm serve [--port 7777] [--host 127.0.0.1] [--data-dir <dir>] [--web-dir <dir>]
  agswarm mcp --swarm <id> [--agent coordinator] [--data-dir <dir>]
  agswarm status [--swarm <id>] [--json]
  agswarm add --name <name> --brief "<text>" [--swarm <id>] [--as coordinator] [--model <id>] [--workspace inherit|share|branch] [--channels a,b] [--fork <member>] [--n <num>]
  agswarm post "<text>" [--swarm <id>] [--as coordinator] [--channel main]
  agswarm read [--swarm <id>] [--as coordinator] [--since 0] [--limit 20] [--channel *] [--status]
  agswarm wait --since <seq> [--swarm <id>] [--as <member>] [--anything] [--timeout 30000]
  agswarm kill --name <name> [--swarm <id>] [--as coordinator]
  agswarm channel <create|list|subscribe|unsubscribe|archive> [--channel <name>] [--topic "..."] [--name <member>] [--swarm <id>] [--as coordinator]
  agswarm models [--all] [--swarm <id>]
  agswarm demo [--title "..."] [--sync] [--data-dir <dir>]
`);
}

function resolveSwarmId(engine: SwarmEngine, flags: Record<string, string | boolean>, positionalIdx?: string): string {
  const id = strFlag(flags, "swarm") ?? positionalIdx ?? engine.getDefaultSwarmId();
  if (!id) {
    throw new SwarmError("SWARM_NOT_FOUND", "No swarm found. Run `agswarm init` or `agswarm demo` first.", 404);
  }
  return id;
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || boolFlag(flags, "help")) {
    printHelp();
    return;
  }

  const dataDir = strFlag(flags, "data-dir") ?? process.env.SWARM_DATA_DIR ?? DEFAULT_DATA_DIR;
  const engine = new SwarmEngine({ dataDir });

  if (cmd === "init" || cmd === "create") {
    const roster = engine.createSwarm({
      swarmId: strFlag(flags, "swarm"),
      title: strFlag(flags, "title"),
      workspace: strFlag(flags, "workspace"),
      coordinatorModel: strFlag(flags, "model"),
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          swarm_id: roster.swarm_id,
          title: roster.title,
          open_board: engine.openBoardUrl(roster.swarm_id),
          data_dir: dataDir,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "serve") {
    const port = Number(strFlag(flags, "port") ?? process.env.PORT ?? "7777");
    const host = strFlag(flags, "host") ?? "127.0.0.1";
    const webDir = strFlag(flags, "web-dir") ?? DEFAULT_WEB_DIR;
    const server = new SwarmHttpServer({ engine, webDir, host, port });
    const info = await server.start();
    console.log(`Antigravity Swarm UI & API listening at ${info.url}`);
    console.log(`Data directory: ${dataDir}`);
    process.on("SIGINT", async () => {
      await server.stop();
      process.exit(0);
    });
    process.on("SIGTERM", async () => {
      await server.stop();
      process.exit(0);
    });
    return;
  }

  if (cmd === "mcp") {
    const swarmId = resolveSwarmId(engine, flags, positional[1]);
    engine.ensureSwarm(swarmId);
    const agent = strFlag(flags, "agent") ?? strFlag(flags, "as") ?? "coordinator";
    const timeoutMs = Number(strFlag(flags, "timeout") ?? "30000");
    const mcp = new McpStdioServer({
      engine,
      swarmId,
      agent,
      waitTimeoutMs: timeoutMs,
    });
    mcp.start();
    return;
  }

  if (cmd === "status") {
    const swarmId = resolveSwarmId(engine, flags, positional[1]);
    const out = engine.dispatchSwarm(swarmId, "coordinator", { action: "status" });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "models") {
    const all = boolFlag(flags, "all");
    const swarmId = strFlag(flags, "swarm") ?? engine.getDefaultSwarmId();
    if (swarmId && engine.store.swarmExists(swarmId)) {
      const out = engine.dispatchSwarm(swarmId, "coordinator", { action: "models", all });
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(JSON.stringify({ models: engine.models.listModels(all) }, null, 2));
    }
    return;
  }

  if (cmd === "add") {
    const swarmId = resolveSwarmId(engine, flags);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const channelsRaw = strFlag(flags, "channels");
    const nRaw = strFlag(flags, "n");
    const out = engine.dispatchSwarm(swarmId, caller, {
      action: "add",
      name: strFlag(flags, "name") ?? positional[1],
      brief: strFlag(flags, "brief") ?? positional[2],
      model: strFlag(flags, "model"),
      workspace: strFlag(flags, "workspace") as WorkspaceMode | undefined,
      fork: strFlag(flags, "fork"),
      n: nRaw ? Number(nRaw) : undefined,
      channels: channelsRaw ? channelsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "post") {
    const swarmId = resolveSwarmId(engine, flags);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const text = strFlag(flags, "text") ?? positional.slice(1).join(" ");
    const out = engine.dispatchPostMessage(swarmId, caller, {
      text,
      channel: strFlag(flags, "channel"),
      request_id: strFlag(flags, "request-id"),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "read") {
    const swarmId = resolveSwarmId(engine, flags, positional[1]);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const sinceRaw = strFlag(flags, "since");
    const limitRaw = strFlag(flags, "limit");
    const out = engine.dispatchReadBoard(swarmId, caller, {
      since: sinceRaw !== undefined ? Number(sinceRaw) : undefined,
      limit: limitRaw !== undefined ? Number(limitRaw) : undefined,
      channel: strFlag(flags, "channel"),
      status: boolFlag(flags, "status"),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "wait") {
    const swarmId = resolveSwarmId(engine, flags);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const since = Number(strFlag(flags, "since") ?? "0");
    const timeoutMs = Number(strFlag(flags, "timeout") ?? "30000");
    const out = await engine.dispatchSwarmWait(
      swarmId,
      caller,
      { since, mentions_only: !boolFlag(flags, "anything") },
      { block: true, timeoutMs },
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "kill") {
    const swarmId = resolveSwarmId(engine, flags);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const out = engine.dispatchSwarm(swarmId, caller, {
      action: "kill",
      name: strFlag(flags, "name") ?? positional[1],
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "channel") {
    const swarmId = resolveSwarmId(engine, flags);
    const caller = strFlag(flags, "as") ?? "coordinator";
    const op = (positional[1] ?? strFlag(flags, "op")) as
      | "create"
      | "list"
      | "subscribe"
      | "unsubscribe"
      | "archive";
    const out = engine.dispatchSwarm(swarmId, caller, {
      action: "channel",
      op,
      channel: strFlag(flags, "channel") ?? positional[2],
      topic: strFlag(flags, "topic"),
      name: strFlag(flags, "name"),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "demo") {
    const result = await runDemoScenario(engine, {
      swarmId: strFlag(flags, "swarm"),
      title: strFlag(flags, "title"),
      sync: true,
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  throw new SwarmError("UNKNOWN_COMMAND", `Unknown command "${cmd}". Run "agswarm --help".`, 400);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${msg}`);
  process.exit(1);
});
