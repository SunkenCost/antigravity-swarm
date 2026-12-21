import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { SwarmEngine } from "../core/engine.js";
import { SwarmError, type SwarmStreamEvent } from "../core/types.js";
import { ToolDispatcher } from "../tools/dispatcher.js";
import { runDemoScenario } from "../runner/demo.js";

const STATIC_MIME = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
]);

export interface SwarmHttpServerOptions {
  engine: SwarmEngine;
  webDir: string;
  host?: string;
  port?: number;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  const maxBytes = 1024 * 1024;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new SwarmError("BODY_TOO_LARGE", "Request body exceeds 1 MiB", 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new SwarmError("INVALID_JSON", "JSON body must be an object", 400);
  } catch (err) {
    if (err instanceof SwarmError) throw err;
    throw new SwarmError("INVALID_JSON", "Malformed JSON body", 400);
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof SwarmError) {
    sendJson(res, err.statusCode, { ok: false, error: err.message, code: err.code });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  sendJson(res, 500, { ok: false, error: message, code: "INTERNAL_ERROR" });
}

export class SwarmHttpServer {
  public readonly engine: SwarmEngine;
  public readonly webDir: string;
  public readonly host: string;
  public port: number;
  private readonly dispatcher: ToolDispatcher;
  private server: http.Server | null = null;
  private readonly sseClients = new Set<{
    res: http.ServerResponse;
    swarmId: string;
    heartbeat: ReturnType<typeof setInterval>;
  }>();
  private readonly onEngineEvent: (ev: SwarmStreamEvent) => void;

  constructor(opts: SwarmHttpServerOptions) {
    this.engine = opts.engine;
    this.webDir = path.resolve(opts.webDir);
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 7777;
    this.dispatcher = new ToolDispatcher(this.engine);

    this.onEngineEvent = (ev: SwarmStreamEvent) => {
      if (ev.type === "heartbeat") return;
      const payload = `data: ${JSON.stringify(ev)}\n\n`;
      for (const client of this.sseClients) {
        if (client.swarmId === ev.swarm_id) {
          try {
            client.res.write(payload);
          } catch {
            this.removeSseClient(client);
          }
        }
      }
    };
  }

  private removeSseClient(client: {
    res: http.ServerResponse;
    swarmId: string;
    heartbeat: ReturnType<typeof setInterval>;
  }): void {
    clearInterval(client.heartbeat);
    this.sseClients.delete(client);
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    this.engine.on("event", this.onEngineEvent);
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        this.server!.off("error", reject);
        resolve();
      });
    });

    const addr = this.server.address();
    if (addr && typeof addr === "object") {
      this.port = addr.port;
    }
    const url = `http://${this.host}:${this.port}`;
    this.engine.baseUrl = url;
    return { host: this.host, port: this.port, url };
  }

  public async stop(): Promise<void> {
    this.engine.off("event", this.onEngineEvent);
    for (const client of Array.from(this.sseClients)) {
      this.removeSseClient(client);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }
  }

  private resolveSwarmId(url: URL, body?: Record<string, unknown>): string | null {
    const fromBody =
      (typeof body?.swarm_id === "string" && body.swarm_id.trim()) ||
      (typeof body?.swarm === "string" && body.swarm.trim()) ||
      null;
    const fromQuery =
      url.searchParams.get("swarm")?.trim() ||
      url.searchParams.get("swarm_id")?.trim() ||
      url.searchParams.get("conversationId")?.trim() ||
      null;
    return fromBody || fromQuery || this.engine.getDefaultSwarmId();
  }

  private resolveCaller(body: Record<string, unknown>): string {
    if (typeof body.agent === "string" && body.agent.trim()) return body.agent.trim();
    if (typeof body.caller === "string" && body.caller.trim()) return body.caller.trim();
    return "coordinator";
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const pathname = url.pathname;

    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, x-swarm-id, x-swarm-agent, x-sidecar-background-poll");

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (method === "GET" && pathname === "/api/swarms") {
        const swarms = this.engine.listSwarms();
        sendJson(res, 200, {
          swarms,
          default_swarm_id: swarms[0]?.swarm_id ?? null,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/models") {
        const all = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        sendJson(res, 200, { models: this.engine.models.listModels(all) });
        return;
      }

      if (method === "GET" && pathname === "/api/swarm") {
        const swarmId = this.resolveSwarmId(url);
        if (!swarmId || !this.engine.store.swarmExists(swarmId)) {
          sendJson(res, 200, {
            conversationId: url.searchParams.get("conversationId") ?? null,
            swarm: null,
            member: null,
          });
          return;
        }
        const tailStr = url.searchParams.get("tail");
        const sinceStr = url.searchParams.get("since");
        const knownStr = url.searchParams.get("known");
        const snap = this.engine.getSnapshot(swarmId, {
          member: url.searchParams.get("member") ?? undefined,
          etag: url.searchParams.get("etag") ?? undefined,
          omitRaw: url.searchParams.get("omitRaw") === "1",
          tail: tailStr ? Number(tailStr) : undefined,
          since: sinceStr !== null ? Number(sinceStr) : undefined,
          known: knownStr !== null ? Number(knownStr) : undefined,
          rosterKey: url.searchParams.get("rosterKey") ?? undefined,
          viewKey: url.searchParams.get("viewKey") ?? undefined,
        });
        sendJson(res, 200, snap);
        return;
      }

      if (method === "GET" && pathname === "/api/swarm/messages") {
        const swarmId = this.resolveSwarmId(url);
        if (!swarmId) {
          throw new SwarmError("SWARM_NOT_FOUND", "No swarm specified or available", 404);
        }
        const before = Number(url.searchParams.get("before") ?? "-1");
        const beforeSeq = Number(url.searchParams.get("beforeSeq") ?? "-1");
        const rosterKey = url.searchParams.get("rosterKey") ?? "";
        const limitStr = url.searchParams.get("limit");
        const fromSeqStr = url.searchParams.get("fromSeq");
        const page = this.engine.getMessagePage(swarmId, {
          before,
          beforeSeq,
          rosterKey,
          limit: limitStr ? Number(limitStr) : undefined,
          fromSeq: fromSeqStr ? Number(fromSeqStr) : undefined,
        });
        sendJson(res, 200, page);
        return;
      }

      if (method === "GET" && pathname === "/api/swarm/raw") {
        const swarmId = this.resolveSwarmId(url);
        if (!swarmId) {
          throw new SwarmError("SWARM_NOT_FOUND", "No swarm specified or available", 404);
        }
        sendJson(res, 200, this.engine.getRawFiles(swarmId));
        return;
      }

      if (method === "GET" && pathname === "/api/frame") {
        const swarmId = this.resolveSwarmId(url);
        const targetPath = url.searchParams.get("path") ?? "";
        if (!swarmId || !targetPath) {
          sendJson(res, 404, { ok: false, error: "Frame not found" });
          return;
        }
        const validated = this.engine.resolveFrame(swarmId, targetPath);
        if (!validated) {
          sendJson(res, 404, { ok: false, error: "Frame not found or blocked by security guard" });
          return;
        }
        const buf = fs.readFileSync(validated.realPath);
        res.writeHead(200, {
          "content-type": validated.mimeType,
          "content-length": buf.length,
          "cache-control": "private, max-age=3600",
        });
        res.end(buf);
        return;
      }

      if (method === "GET" && pathname === "/api/swarm/events") {
        const swarmId = this.resolveSwarmId(url);
        if (!swarmId || !this.engine.store.swarmExists(swarmId)) {
          sendJson(res, 404, { ok: false, error: "Swarm not found" });
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        res.flushHeaders();
        res.write(": connected\n\n");

        const sinceStr = url.searchParams.get("since");
        if (sinceStr !== null && sinceStr !== "") {
          const since = Number(sinceStr);
          const roster = this.engine.ensureSwarm(swarmId);
          const allMsgs = this.engine.store.readBoard(swarmId);
          for (const msg of allMsgs) {
            if (msg.seq > since) {
              const ev: SwarmStreamEvent = {
                type: "message",
                swarm_id: swarmId,
                seq: msg.seq,
                message: this.engine.processMessage(msg, roster, allMsgs),
              };
              res.write(`data: ${JSON.stringify(ev)}\n\n`);
            }
          }
        } else {
          const snap = this.engine.getSnapshot(swarmId, { omitRaw: true });
          if (!("unchanged" in snap)) {
            const ev: SwarmStreamEvent = {
              type: "snapshot",
              swarm_id: swarmId,
              head: snap.head,
              data: snap,
            };
            res.write(`data: ${JSON.stringify(ev)}\n\n`);
          }
        }

        const heartbeat = setInterval(() => {
          try {
            const hb: SwarmStreamEvent = { type: "heartbeat", ts: Date.now() };
            res.write(`data: ${JSON.stringify(hb)}\n\n`);
          } catch {
            this.removeSseClient(client);
          }
        }, 15000);
        heartbeat.unref?.();

        const client = { res, swarmId, heartbeat };
        this.sseClients.add(client);
        req.on("close", () => this.removeSseClient(client));
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/swarm/conversations/")) {
        const memberName = decodeURIComponent(pathname.slice("/api/swarm/conversations/".length));
        const swarmId = this.resolveSwarmId(url);
        if (!swarmId) {
          throw new SwarmError("SWARM_NOT_FOUND", "No swarm specified or available", 404);
        }
        const roster = this.engine.ensureSwarm(swarmId);
        const member = roster.members[memberName];
        if (!member) {
          throw new SwarmError("UNKNOWN_MEMBER", `Member "${memberName}" not found`, 404);
        }
        const steps = this.engine.store.readConversation(swarmId, member.conversation_id);
        sendJson(res, 200, {
          swarm: swarmId,
          member: memberName,
          conversation_id: member.conversation_id,
          steps,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/swarms") {
        const body = await readJsonBody(req);
        const roster = this.engine.createSwarm({
          swarmId: typeof body.swarm_id === "string" ? body.swarm_id : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          workspace: typeof body.workspace === "string" ? body.workspace : undefined,
          coordinatorModel:
            typeof body.coordinator_model === "string" ? body.coordinator_model : undefined,
        });
        sendJson(res, 201, {
          ok: true,
          swarm_id: roster.swarm_id,
          title: roster.title,
          open_board: this.engine.openBoardUrl(roster.swarm_id),
        });
        return;
      }

      if (method === "POST" && (pathname === "/api/actions/post" || pathname === "/api/swarm/post")) {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchPostMessage(swarmId, caller, {
          text: String(body.text ?? ""),
          channel: typeof body.channel === "string" ? body.channel : undefined,
          request_id: typeof body.request_id === "string" ? body.request_id : undefined,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/api/swarm/feedback") {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const text = String(body.text ?? "").trim();
        if (!text) throw new SwarmError("INVALID_PARAMS", "feedback text is required", 400);
        const result = this.engine.dispatchPostMessage(swarmId, "coordinator", {
          text: `@narrator user feedback: ${text}`,
          channel: "main",
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && (pathname === "/api/actions/add" || pathname === "/api/swarm/members")) {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "add",
          name: typeof body.name === "string" ? body.name : undefined,
          brief: typeof body.brief === "string" ? body.brief : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          n: typeof body.n === "number" ? body.n : undefined,
          tasks: Array.isArray(body.tasks) ? body.tasks.map(String) : undefined,
          fork: typeof body.fork === "string" ? body.fork : undefined,
          workspace:
            body.workspace === "inherit" || body.workspace === "share" || body.workspace === "branch"
              ? body.workspace
              : undefined,
          channels: Array.isArray(body.channels) ? body.channels.map(String) : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/actions/kill") {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "kill",
          name: typeof body.name === "string" ? body.name : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/swarm/members/") && pathname.endsWith("/kill")) {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const name = decodeURIComponent(
          pathname.slice("/api/swarm/members/".length, -"/kill".length),
        );
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, { action: "kill", name });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/actions/model") {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "model",
          name: typeof body.name === "string" ? body.name : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/swarm/members/") && pathname.endsWith("/model")) {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const name = decodeURIComponent(
          pathname.slice("/api/swarm/members/".length, -"/model".length),
        );
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "model",
          name,
          model: typeof body.model === "string" ? body.model : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/actions/channel") {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "channel",
          op: body.op as "create" | "list" | "subscribe" | "unsubscribe" | "archive",
          channel: typeof body.channel === "string" ? body.channel : undefined,
          topic: typeof body.topic === "string" ? body.topic : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/actions/title") {
        const body = await readJsonBody(req);
        const swarmId = this.resolveSwarmId(url, body);
        if (!swarmId) throw new SwarmError("SWARM_NOT_FOUND", "No active swarm", 404);
        const caller = this.resolveCaller(body);
        const result = this.engine.dispatchSwarm(swarmId, caller, {
          action: "title",
          title: typeof body.title === "string" ? body.title : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/actions/demo") {
        const body = await readJsonBody(req);
        const result = await runDemoScenario(this.engine, {
          swarmId: typeof body.swarm_id === "string" ? body.swarm_id : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          sync: body.sync === true,
          stepDelayMs: typeof body.stepDelayMs === "number" ? body.stepDelayMs : 220,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/mcp") {
        const body = await readJsonBody(req);
        const id = body.id ?? null;
        const rpcMethod = String(body.method ?? "");
        const params = (body.params as Record<string, unknown>) ?? {};
        const swarmId =
          String(req.headers["x-swarm-id"] ?? "").trim() || this.engine.getDefaultSwarmId();
        const agent = String(req.headers["x-swarm-agent"] ?? "coordinator").trim() || "coordinator";

        if (rpcMethod === "initialize") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "antigravity-swarm", version: "1.0.0" },
            },
          });
          return;
        }
        if (rpcMethod === "tools/list") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: { tools: this.dispatcher.listTools() },
          });
          return;
        }
        if (rpcMethod === "tools/call") {
          if (!swarmId) {
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "No active swarm; pass X-Swarm-Id header" },
            });
            return;
          }
          const toolName = String(params.name ?? "");
          const args = (params.arguments as Record<string, unknown>) ?? {};
          const out = await this.dispatcher.callTool(swarmId, agent, toolName, args, {
            blockOnWait: true,
            timeoutMs: 30000,
          });
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
            },
          });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${rpcMethod}` },
        });
        return;
      }

      if (method === "GET") {
        this.serveStatic(pathname, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      sendError(res, err);
    }
  }

  private serveStatic(pathname: string, res: http.ServerResponse): void {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(this.webDir, rel);
    const rootPrefix = this.webDir.endsWith(path.sep) ? this.webDir : this.webDir + path.sep;
    if (resolved !== this.webDir && !resolved.startsWith(rootPrefix)) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }

    let filePath = resolved;
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      const indexFallback = path.join(this.webDir, "index.html");
      if (!pathname.startsWith("/api/") && fs.existsSync(indexFallback)) {
        filePath = indexFallback;
      } else {
        sendJson(res, 404, { ok: false, error: "Not found" });
        return;
      }
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = STATIC_MIME.get(ext) ?? "application/octet-stream";
    const buf = fs.readFileSync(filePath);
    res.writeHead(200, {
      "content-type": mime,
      "content-length": buf.length,
      "cache-control": "no-cache",
    });
    res.end(buf);
  }
}
