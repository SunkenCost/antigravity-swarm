import { SWARM_TOOL_DEFINITIONS, type ToolDefinition } from "../tools/dispatcher.js";
import type { ConversationStep, ModelInfo } from "../core/types.js";

export interface TurnToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface TurnRequest {
  model: string;
  systemPrompt: string;
  messages: ConversationStep[];
  tools: ToolDefinition[];
}

export type TurnEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; call: TurnToolCall }
  | { type: "done" };

export interface ModelProvider {
  id: string;
  listModels(): Promise<ModelInfo[]>;
  streamTurn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent>;
}

export class QuotaExhaustedError extends Error {
  public readonly statusCode: number;
  constructor(message: string, statusCode = 429) {
    super(message);
    this.name = "QuotaExhaustedError";
    this.statusCode = statusCode;
  }
}

export class OpenAICompatibleProvider implements ModelProvider {
  public readonly id = "openai";
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(opts?: { apiKey?: string; baseUrl?: string }) {
    this.apiKey = opts?.apiKey ?? process.env.SWARM_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (
      opts?.baseUrl ??
      process.env.SWARM_OPENAI_BASE_URL ??
      process.env.OPENAI_BASE_URL ??
      "https://api.openai.com/v1"
    ).replace(/\/$/, "");
  }

  public isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: "gpt-4o",
        display_name: "GPT-4o",
        provider: "openai",
        suggested: true,
        quota_remaining: 1,
        quota_resets: "",
        quota_note: "",
      },
      {
        id: "o3-mini",
        display_name: "o3-mini",
        provider: "openai",
        suggested: false,
        quota_remaining: 1,
        quota_resets: "",
        quota_note: "",
      },
    ];
  }

  public async *streamTurn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
    if (!this.apiKey) {
      throw new Error("SWARM_OPENAI_API_KEY / OPENAI_API_KEY is not set");
    }

    const messages = [
      { role: "system", content: req.systemPrompt },
      ...req.messages.map((m) => ({
        role: m.role === "tool" ? "user" : m.role,
        content: m.role === "tool" ? `[tool:${m.tool_name}] ${JSON.stringify(m.tool_result ?? m.content)}` : m.content,
      })),
    ];

    const tools = (req.tools.length > 0 ? req.tools : SWARM_TOOL_DEFINITIONS).map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    const resp = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: req.model,
        messages,
        tools,
        tool_choice: "auto",
      }),
      signal,
    });

    if (resp.status === 429) {
      const body = await resp.text().catch(() => "Rate limit exceeded");
      throw new QuotaExhaustedError(`OpenAI 429: ${body}`, 429);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => resp.statusText);
      if (/RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(body)) {
        throw new QuotaExhaustedError(`OpenAI quota error: ${body}`, resp.status);
      }
      throw new Error(`OpenAI API error (${resp.status}): ${body}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (msg?.content) {
      yield { type: "text", text: msg.content };
    }
    if (msg?.tool_calls) {
      for (const tc of msg.tool_calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          args = {};
        }
        yield {
          type: "tool_call",
          call: { id: tc.id, name: tc.function.name, args },
        };
      }
    }
    yield { type: "done" };
  }
}

export class AnthropicProvider implements ModelProvider {
  public readonly id = "anthropic";
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(opts?: { apiKey?: string; baseUrl?: string }) {
    this.apiKey =
      opts?.apiKey ?? process.env.SWARM_ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? "";
    this.baseUrl = (
      opts?.baseUrl ??
      process.env.SWARM_ANTHROPIC_BASE_URL ??
      process.env.ANTHROPIC_BASE_URL ??
      "https://api.anthropic.com/v1"
    ).replace(/\/$/, "");
  }

  public isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: "claude-sonnet-4",
        display_name: "Claude Sonnet 4",
        provider: "anthropic",
        suggested: true,
        quota_remaining: 1,
        quota_resets: "",
        quota_note: "",
      },
      {
        id: "claude-opus-4",
        display_name: "Claude Opus 4",
        provider: "anthropic",
        suggested: false,
        quota_remaining: 1,
        quota_resets: "",
        quota_note: "",
      },
    ];
  }

  public async *streamTurn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent> {
    if (!this.apiKey) {
      throw new Error("SWARM_ANTHROPIC_API_KEY / ANTHROPIC_API_KEY is not set");
    }

    const messages = req.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.role === "tool" ? `[tool:${m.tool_name}] ${JSON.stringify(m.tool_result ?? m.content)}` : m.content,
      }));

    const tools = (req.tools.length > 0 ? req.tools : SWARM_TOOL_DEFINITIONS).map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

    const resp = await fetch(`${this.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: 2048,
        system: req.systemPrompt,
        messages: messages.length > 0 ? messages : [{ role: "user", content: "Proceed with your assignment." }],
        tools,
      }),
      signal,
    });

    if (resp.status === 429) {
      const body = await resp.text().catch(() => "Rate limit exceeded");
      throw new QuotaExhaustedError(`Anthropic 429: ${body}`, 429);
    }
    if (!resp.ok) {
      const body = await resp.text().catch(() => resp.statusText);
      if (/RESOURCE_EXHAUSTED|quota|rate.?limit|overloaded/i.test(body)) {
        throw new QuotaExhaustedError(`Anthropic quota error: ${body}`, resp.status);
      }
      throw new Error(`Anthropic API error (${resp.status}): ${body}`);
    }

    const data = (await resp.json()) as {
      content?: Array<
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
      >;
    };

    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) {
        yield { type: "text", text: block.text };
      } else if (block.type === "tool_use") {
        yield {
          type: "tool_call",
          call: { id: block.id, name: block.name, args: block.input ?? {} },
        };
      }
    }
    yield { type: "done" };
  }
}

export type DeterministicHandler = (
  req: TurnRequest,
) => Promise<TurnEvent[]> | TurnEvent[];

export class LocalDeterministicProvider implements ModelProvider {
  public readonly id = "local";
  private readonly handler?: DeterministicHandler;

  constructor(handler?: DeterministicHandler) {
    this.handler = handler;
  }

  public async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: "local-deterministic",
        display_name: "Local Deterministic",
        provider: "local",
        suggested: true,
        quota_remaining: 1,
        quota_resets: "",
        quota_note: "Built-in zero-key runner",
      },
    ];
  }

  public async *streamTurn(req: TurnRequest, _signal: AbortSignal): AsyncIterable<TurnEvent> {
    if (this.handler) {
      const events = await this.handler(req);
      for (const ev of events) yield ev;
      return;
    }

    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    const hasPosted = req.messages.some(
      (m) => m.role === "tool" && m.tool_name === "post_message",
    );

    if (!hasPosted) {
      const summary = lastUser?.content.slice(0, 100) ?? "assigned task";
      yield {
        type: "tool_call",
        call: {
          id: "local-post-1",
          name: "post_message",
          args: {
            text: `@coordinator [done] Completed local run for: ${summary}`,
          },
        },
      };
      yield {
        type: "tool_call",
        call: {
          id: "local-wait-1",
          name: "swarm_wait",
          args: { since: 0, mentions_only: true },
        },
      };
    } else {
      yield { type: "text", text: "Parked and waiting for next mention." };
    }
    yield { type: "done" };
  }
}
