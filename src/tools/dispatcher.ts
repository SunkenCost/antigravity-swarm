import {
  SwarmEngine,
  type PostMessageParams,
  type ReadBoardParams,
  type SwarmActionParams,
  type SwarmWaitParams,
} from "../core/engine.js";
import { SwarmError } from "../core/types.js";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const SWARM_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "swarm",
    description:
      "Manage the swarm roster, models, title, and topic channels. Actions: status, models, add, model, kill, title, channel.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["status", "models", "add", "model", "kill", "title", "channel"],
        },
        name: {
          type: "string",
          description:
            "Roster name (or base name for n/tasks, group prefix for kill/model, or 'all' for model).",
        },
        brief: {
          type: "string",
          description: "Required for add. Publicly posted to the board as '@<name> <brief>'.",
        },
        model: {
          type: "string",
          description: "Model ID or display name for add/model. Omit to inherit caller's model.",
        },
        n: {
          type: "integer",
          minimum: 1,
          description: "For add: spawn n homogeneous copies <name>-1 .. <name>-<n>.",
        },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "For add: spawn len(tasks) sharded workers <name>-1 .. <name>-<k>.",
        },
        fork: {
          type: "string",
          description: "For add: roster name (or 'coordinator') whose conversation to fork.",
        },
        workspace: {
          type: "string",
          enum: ["inherit", "share", "branch"],
          default: "inherit",
          description: "Workspace isolation mode: inherit, share (git worktree), or branch (git clone).",
        },
        channels: {
          type: "array",
          items: { type: "string" },
          description: "Initial topic channels to subscribe the new worker(s) to.",
        },
        all: {
          type: "boolean",
          description: "For models: list all accepted models rather than only suggested ones.",
        },
        title: {
          type: "string",
          description: "For title: short human-readable title for the swarm (coordinator only).",
        },
        op: {
          type: "string",
          enum: ["create", "list", "subscribe", "unsubscribe", "archive"],
          description: "For action='channel'.",
        },
        channel: {
          type: "string",
          description: "For action='channel': channel name without leading #.",
        },
        topic: {
          type: "string",
          description: "For action='channel', op='create': short channel topic.",
        },
      },
    },
  },
  {
    name: "post_message",
    description:
      "Post a message to the shared swarm message board. Use @name, @prefix, @all, or @#channel to wake other agents.",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: {
        text: {
          type: "string",
          minLength: 1,
          description: "Message text to post.",
        },
        channel: {
          type: "string",
          description: "Target channel (defaults to caller's first subscribed channel, or 'main').",
        },
        request_id: {
          type: "string",
          description: "Optional idempotency key for safe retries.",
        },
      },
    },
  },
  {
    name: "read_board",
    description:
      "Read messages from the swarm message board, oldest first, or inspect live member status (status: true).",
    inputSchema: {
      type: "object",
      properties: {
        since: {
          type: "integer",
          minimum: 0,
          description: "Return oldest visible messages with seq > since.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 20,
          description: "Maximum messages to return.",
        },
        seqs: {
          type: "array",
          items: { type: "integer" },
          description: "Return exact messages by sequence number, ignoring since/limit.",
        },
        channel: {
          type: "string",
          description: "Filter to one channel, or '*' for all channels. Omit for caller's own view.",
        },
        status: {
          type: "boolean",
          description: "If true, return the live member roster table.",
        },
      },
    },
  },
  {
    name: "swarm_wait",
    description:
      "Sleep until another member posts a concerning message on the board. Costs zero tokens while waiting.",
    inputSchema: {
      type: "object",
      required: ["since"],
      properties: {
        since: {
          type: "integer",
          minimum: 0,
          description: "Highest sequence number the caller has actually read.",
        },
        mentions_only: {
          type: "boolean",
          default: true,
          description: "Wake only for @name, @prefix, @all, or @#channel in caller's channels.",
        },
      },
    },
  },
];

export class ToolDispatcher {
  constructor(private readonly engine: SwarmEngine) {}

  public listTools(): ToolDefinition[] {
    return SWARM_TOOL_DEFINITIONS;
  }

  public async callTool(
    swarmId: string,
    callerName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: { blockOnWait?: boolean; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    switch (toolName) {
      case "swarm":
        return this.engine.dispatchSwarm(
          swarmId,
          callerName,
          args as unknown as SwarmActionParams,
        );
      case "post_message":
        return this.engine.dispatchPostMessage(
          swarmId,
          callerName,
          args as unknown as PostMessageParams,
        );
      case "read_board":
        return this.engine.dispatchReadBoard(
          swarmId,
          callerName,
          args as unknown as ReadBoardParams,
        );
      case "swarm_wait":
        return this.engine.dispatchSwarmWait(
          swarmId,
          callerName,
          args as unknown as SwarmWaitParams,
          {
            block: opts?.blockOnWait ?? false,
            signal: opts?.signal,
            timeoutMs: opts?.timeoutMs,
          },
        );
      default:
        throw new SwarmError("UNKNOWN_TOOL", `Unknown tool "${toolName}"`, 400);
    }
  }
}
