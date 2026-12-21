import { SwarmEngine } from "../core/engine.js";
import { ToolDispatcher } from "../tools/dispatcher.js";
import {
  AnthropicProvider,
  LocalDeterministicProvider,
  OpenAICompatibleProvider,
  QuotaExhaustedError,
  type ModelProvider,
  type TurnToolCall,
} from "./providers.js";

export interface WorkerRunnerOptions {
  providers?: ModelProvider[];
  maxTurnsPerWake?: number;
}

export class WorkerRunner {
  private readonly dispatcher: ToolDispatcher;
  private readonly providers = new Map<string, ModelProvider>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly maxTurnsPerWake: number;

  constructor(
    private readonly engine: SwarmEngine,
    opts: WorkerRunnerOptions = {},
  ) {
    this.dispatcher = new ToolDispatcher(engine);
    this.maxTurnsPerWake = opts.maxTurnsPerWake ?? 8;

    const defaults: ModelProvider[] = [
      new LocalDeterministicProvider(),
      new OpenAICompatibleProvider(),
      new AnthropicProvider(),
    ];
    for (const p of [...defaults, ...(opts.providers ?? [])]) {
      this.providers.set(p.id, p);
    }
  }

  public registerProvider(provider: ModelProvider): void {
    this.providers.set(provider.id, provider);
  }

  private resolveProvider(modelId: string): ModelProvider {
    try {
      const info = this.engine.models.resolveModel(modelId);
      const found = this.providers.get(info.provider);
      if (found) return found;
    } catch {
      // fall through
    }
    return this.providers.get("local")!;
  }

  public buildSystemPrompt(swarmId: string, memberName: string): string {
    const roster = this.engine.ensureSwarm(swarmId);
    const member = roster.members[memberName];
    const channels = member?.channels?.length ? member.channels.join(", ") : "main";
    return [
      `You are ${memberName}, a member of swarm "${roster.title}" (${swarmId}).`,
      `Role: ${member?.role ?? "worker"}. Workspace: ${member?.workspace ?? process.cwd()}.`,
      `Channels: ${channels}.`,
      `Use read_board, post_message, swarm, and swarm_wait to coordinate.`,
      `Address peers with @name, @all, or @#channel. Start your final deliverable with "@coordinator [done] ...".`,
    ].join("\n");
  }

  public cancelWorker(swarmId: string, memberName: string): void {
    const key = `${swarmId}::${memberName}`;
    const ctrl = this.activeControllers.get(key);
    if (ctrl) {
      ctrl.abort();
      this.activeControllers.delete(key);
    }
  }

  public async runTurn(swarmId: string, memberName: string): Promise<{ parked: boolean; quotaPaused: boolean }> {
    const key = `${swarmId}::${memberName}`;
    this.cancelWorker(swarmId, memberName);
    const controller = new AbortController();
    this.activeControllers.set(key, controller);

    try {
      const roster = this.engine.ensureSwarm(swarmId);
      const member = roster.members[memberName];
      if (!member || member.killed) {
        return { parked: true, quotaPaused: false };
      }

      this.engine.setMemberState(swarmId, memberName, "working", `Running on ${member.model}`);

      if (this.engine.models.isLowQuota(member.model)) {
        this.engine.store.appendConversationStep(swarmId, member.conversation_id, {
          ts: new Date().toISOString(),
          role: "system",
          content: `[quota] Low quota warning for model ${member.model}.`,
        });
      }

      const provider = this.resolveProvider(member.model);
      let parked = false;

      for (let step = 0; step < this.maxTurnsPerWake; step++) {
        if (controller.signal.aborted) break;
        const freshRoster = this.engine.ensureSwarm(swarmId);
        const freshMember = freshRoster.members[memberName];
        if (!freshMember || freshMember.killed) break;

        const history = this.engine.store.readConversation(swarmId, freshMember.conversation_id);
        const toolCalls: TurnToolCall[] = [];
        let assistantText = "";

        for await (const ev of provider.streamTurn(
          {
            model: freshMember.model,
            systemPrompt: this.buildSystemPrompt(swarmId, memberName),
            messages: history,
            tools: this.dispatcher.listTools(),
          },
          controller.signal,
        )) {
          if (ev.type === "text") assistantText += ev.text;
          if (ev.type === "tool_call") toolCalls.push(ev.call);
        }

        if (assistantText) {
          this.engine.store.appendConversationStep(swarmId, freshMember.conversation_id, {
            ts: new Date().toISOString(),
            role: "assistant",
            content: assistantText,
          });
        }

        if (toolCalls.length === 0) {
          const guard = this.engine.runParkGuard(swarmId, memberName);
          if (guard.blocked) {
            continue;
          }
          this.engine.setMemberState(swarmId, memberName, "waiting", "Turn finished");
          parked = true;
          break;
        }

        let calledWaitAndParked = false;
        for (const call of toolCalls) {
          const result = await this.dispatcher.callTool(
            swarmId,
            memberName,
            call.name,
            call.args,
            { blockOnWait: false },
          );
          this.engine.store.appendConversationStep(swarmId, freshMember.conversation_id, {
            ts: new Date().toISOString(),
            role: "tool",
            content: JSON.stringify(result),
            tool_name: call.name,
            tool_args: call.args,
            tool_result: result,
          });
          if (call.name === "swarm_wait" && result.parked === true) {
            calledWaitAndParked = true;
          }
        }

        if (calledWaitAndParked) {
          parked = true;
          break;
        }
      }

      return { parked, quotaPaused: false };
    } catch (err) {
      if (err instanceof QuotaExhaustedError) {
        this.engine.quotaPause(swarmId, memberName, err.message);
        return { parked: true, quotaPaused: true };
      }
      if (!controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        const roster = this.engine.ensureSwarm(swarmId);
        const member = roster.members[memberName];
        if (member && !member.killed) {
          this.engine.store.appendConversationStep(swarmId, member.conversation_id, {
            ts: new Date().toISOString(),
            role: "system",
            content: `Worker error: ${msg}`,
            error: msg,
          });
          this.engine.setMemberState(swarmId, memberName, "waiting", `Error: ${msg}`);
        }
      }
      return { parked: true, quotaPaused: false };
    } finally {
      this.activeControllers.delete(key);
    }
  }
}
