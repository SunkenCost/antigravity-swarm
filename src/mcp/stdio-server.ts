import readline from "node:readline";
import { SwarmEngine } from "../core/engine.js";
import { SwarmError } from "../core/types.js";
import { ToolDispatcher } from "../tools/dispatcher.js";

export interface McpStdioOptions {
  engine: SwarmEngine;
  swarmId: string;
  agent: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  waitTimeoutMs?: number;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export class McpStdioServer {
  private readonly dispatcher: ToolDispatcher;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly waitTimeoutMs: number;
  private rl: readline.Interface | null = null;

  constructor(private readonly opts: McpStdioOptions) {
    this.dispatcher = new ToolDispatcher(opts.engine);
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.waitTimeoutMs = opts.waitTimeoutMs ?? 30000;
  }

  private writeMessage(msg: Record<string, unknown>): void {
    this.output.write(JSON.stringify(msg) + "\n");
  }

  public start(): void {
    this.rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleLine(trimmed);
    });
  }

  public stop(): void {
    this.rl?.close();
    this.rl = null;
  }

  public async handleLine(line: string): Promise<void> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const id = req.id;
    const isNotification = id === undefined;

    try {
      if (req.method === "initialize") {
        if (!isNotification) {
          this.writeMessage({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "antigravity-swarm", version: "1.0.0" },
            },
          });
        }
        return;
      }

      if (req.method === "notifications/initialized" || req.method === "initialized") {
        return;
      }

      if (req.method === "ping") {
        if (!isNotification) {
          this.writeMessage({ jsonrpc: "2.0", id, result: {} });
        }
        return;
      }

      if (req.method === "tools/list") {
        if (!isNotification) {
          this.writeMessage({
            jsonrpc: "2.0",
            id,
            result: { tools: this.dispatcher.listTools() },
          });
        }
        return;
      }

      if (req.method === "tools/call") {
        const params = req.params ?? {};
        const toolName = String(params.name ?? "");
        const args = (params.arguments as Record<string, unknown>) ?? {};
        try {
          const out = await this.dispatcher.callTool(
            this.opts.swarmId,
            this.opts.agent,
            toolName,
            args,
            { blockOnWait: true, timeoutMs: this.waitTimeoutMs },
          );
          if (!isNotification) {
            this.writeMessage({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
                isError: false,
              },
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const code = err instanceof SwarmError ? err.code : "TOOL_ERROR";
          if (!isNotification) {
            this.writeMessage({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: false, code, error: message }) }],
                isError: true,
              },
            });
          }
        }
        return;
      }

      if (!isNotification) {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        });
      }
    } catch (err) {
      if (!isNotification) {
        const message = err instanceof Error ? err.message : String(err);
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message },
        });
      }
    }
  }
}
