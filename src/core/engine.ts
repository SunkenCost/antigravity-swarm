import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import { FileStore, type SwarmSummary } from "./store.js";
import { ModelRegistry } from "./models.js";
import {
  ALL_CHANNELS,
  buildActiveAt,
  buildChannelsAt,
  channelRegistry,
  countsUnread,
  detectMemberRole,
  effectiveChannels,
  MAIN_CHANNEL,
  matchesMemberToken,
  mentionsIn,
  normalizeChannel,
  parseMentions,
  seesIn,
  SHARD_PREFIX_RE,
  validateChannelName,
  validateWorkerName,
} from "./mentions.js";
import {
  boardScreenshotPaths,
  extractPostedFrames,
  validateFramePath,
  type ValidatedFrame,
} from "./screenshots.js";
import { cleanupWorkspace, provisionWorkspace } from "./workspace.js";
import {
  findFirstConcerning,
  findUnseenDirectMention,
  WakeEngine,
  type WakeSignal,
} from "./wake.js";
import {
  SwarmError,
  type BoardMessage,
  type ChannelControl,
  type ChannelMeta,
  type MemberRecord,
  type MemberSnapshot,
  type MentionEdge,
  type PlanJson,
  type ProcessedMessage,
  type RosterFile,
  type SwarmSnapshot,
  type SwarmStreamEvent,
  type SystemAttentionItem,
  type ViewFrame,
  type WorkspaceMode,
} from "./types.js";

export interface SwarmEngineOptions {
  dataDir: string;
  baseUrl?: string;
  defaultModel?: string;
  maxLiveWorkers?: number;
  readBoardMaxBytes?: number;
  rateLimitPerMinute?: number;
  rateLimitBurst?: number;
  extraFrameRoots?: string[];
}

export interface CreateSwarmOptions {
  swarmId?: string;
  title?: string;
  workspace?: string;
  coordinatorModel?: string;
}

export interface SwarmActionParams {
  action: "status" | "models" | "add" | "model" | "kill" | "title" | "channel";
  name?: string;
  brief?: string;
  model?: string;
  n?: number;
  tasks?: string[];
  fork?: string;
  workspace?: WorkspaceMode;
  channels?: string[];
  all?: boolean;
  title?: string;
  op?: "create" | "list" | "subscribe" | "unsubscribe" | "archive";
  channel?: string;
  topic?: string;
}

export interface PostMessageParams {
  text: string;
  channel?: string;
  request_id?: string;
}

export interface ReadBoardParams {
  since?: number;
  limit?: number;
  seqs?: number[];
  channel?: string;
  status?: boolean;
}

export interface SwarmWaitParams {
  since: number;
  mentions_only?: boolean;
}

interface RateBucket {
  tokens: number;
  lastRefill: number;
}

function formatBoardTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function parseBoardTs(msg: BoardMessage): number {
  if (typeof msg.ts === "number" && Number.isFinite(msg.ts)) return msg.ts;
  const parsed = Date.parse(msg.time.includes("T") ? msg.time : msg.time.replace(" ", "T"));
  return Number.isFinite(parsed) ? parsed : 0;
}

export class SwarmEngine extends EventEmitter {
  public readonly store: FileStore;
  public readonly models: ModelRegistry;
  public readonly wake: WakeEngine;
  public baseUrl: string;
  public readonly defaultModel: string;
  public readonly maxLiveWorkers: number;
  public readonly readBoardMaxBytes: number;
  private readonly rateLimitPerMinute: number;
  private readonly rateLimitBurst: number;
  private readonly extraFrameRoots: string[];
  private readonly rateBuckets = new Map<string, RateBucket>();
  private readonly boardEpoch = new Map<string, number>();

  constructor(opts: SwarmEngineOptions) {
    super();
    this.store = new FileStore(opts.dataDir);
    this.models = new ModelRegistry();
    this.wake = new WakeEngine();
    this.baseUrl = opts.baseUrl ?? "http://127.0.0.1:7777";
    this.defaultModel = opts.defaultModel ?? "local-deterministic";
    this.maxLiveWorkers = opts.maxLiveWorkers ?? 16;
    this.readBoardMaxBytes = opts.readBoardMaxBytes ?? 32 * 1024;
    this.rateLimitPerMinute = opts.rateLimitPerMinute ?? 60;
    this.rateLimitBurst = opts.rateLimitBurst ?? 20;
    this.extraFrameRoots = opts.extraFrameRoots ?? [];
  }

  public openBoardUrl(swarmId: string): string {
    return `${this.baseUrl.replace(/\/$/, "")}/?swarm=${encodeURIComponent(swarmId)}`;
  }

  public listSwarms(): SwarmSummary[] {
    return this.store.listSwarms();
  }

  public getDefaultSwarmId(): string | null {
    const swarms = this.listSwarms();
    return swarms.length > 0 ? swarms[0].swarm_id : null;
  }

  public createSwarm(opts: CreateSwarmOptions = {}): RosterFile {
    const swarmId =
      opts.swarmId?.trim() ||
      `swarm-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    if (this.store.swarmExists(swarmId)) {
      throw new SwarmError("SWARM_EXISTS", `Swarm "${swarmId}" already exists`, 409);
    }

    const model = opts.coordinatorModel
      ? this.models.resolveModel(opts.coordinatorModel).id
      : this.defaultModel;
    const now = new Date().toISOString();
    const workspace = path.resolve(opts.workspace ?? process.cwd());
    const coordConvId = `conv-coordinator-${crypto.randomBytes(4).toString("hex")}`;

    const roster: RosterFile = {
      swarm_id: swarmId,
      title: opts.title?.trim() || "Untitled Swarm",
      created_at: now,
      updated_at: now,
      channels: [],
      members: {
        coordinator: {
          name: "coordinator",
          conversation_id: coordConvId,
          role: "coordinator",
          added_by: "user",
          model,
          state: "working",
          wake_mode: "working",
          wait_since: 0,
          last_read_seq: 0,
          last_nudged_seq: 0,
          last_park_blocked_seq: 0,
          killed: false,
          channels: null,
          workspace_mode: "inherit",
          workspace,
          created_at: now,
          updated_at: now,
        },
      },
    };

    this.store.ensureSwarmDirs(swarmId);
    this.store.writeRoster(swarmId, roster);
    this.boardEpoch.set(swarmId, 1);
    return roster;
  }

  public ensureSwarm(swarmId: string): RosterFile {
    if (!this.store.swarmExists(swarmId)) {
      throw new SwarmError("SWARM_NOT_FOUND", `Swarm "${swarmId}" does not exist`, 404);
    }
    return this.store.readRoster(swarmId);
  }

  private getCaller(roster: RosterFile, callerName: string): MemberRecord {
    const m = roster.members[callerName];
    if (!m) {
      throw new SwarmError("UNKNOWN_MEMBER", `Caller "${callerName}" is not in this swarm`, 404);
    }
    if (m.killed || m.state === "killed") {
      throw new SwarmError("MEMBER_KILLED", `Caller "${callerName}" has been killed`, 403);
    }
    return m;
  }

  private resolveTargetMembers(
    roster: RosterFile,
    targetName: string,
    caller: MemberRecord,
    allowSelf: boolean,
    allowAll: boolean,
  ): MemberRecord[] {
    if (targetName === "all") {
      if (!allowAll) {
        throw new SwarmError("INVALID_TARGET", `"all" is not valid for this action`, 400);
      }
      return Object.values(roster.members).filter((m) => {
        if (m.killed || m.state === "killed") return false;
        if (m.name === "coordinator") return false;
        if (caller.role === "coordinator") return true;
        return m.added_by === caller.name;
      });
    }

    const exact = roster.members[targetName];
    if (exact) {
      if (exact.name === caller.name && !allowSelf) {
        throw new SwarmError("FORBIDDEN", `Cannot target self ("${caller.name}")`, 403);
      }
      return [exact];
    }

    const group = Object.values(roster.members).filter((m) => {
      if (m.killed || m.state === "killed") return false;
      const shard = SHARD_PREFIX_RE.exec(m.name);
      return shard !== null && shard[1] === targetName;
    });
    if (group.length > 0) {
      return group;
    }

    throw new SwarmError("UNKNOWN_MEMBER", `Member or group "${targetName}" not found`, 404);
  }

  private assertCanControl(caller: MemberRecord, target: MemberRecord, allowSelf: boolean): void {
    if (target.name === caller.name && allowSelf) return;
    if (caller.role === "coordinator") return;
    if (target.added_by === caller.name) return;
    throw new SwarmError(
      "FORBIDDEN",
      `Member "${caller.name}" cannot control "${target.name}" (owned by "${target.added_by}")`,
      403,
    );
  }

  private checkRateLimit(swarmId: string, callerName: string): void {
    const key = `${swarmId}::${callerName}`;
    const now = Date.now();
    let bucket = this.rateBuckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.rateLimitBurst, lastRefill: now };
      this.rateBuckets.set(key, bucket);
    }
    const elapsedMin = (now - bucket.lastRefill) / 60000;
    bucket.tokens = Math.min(this.rateLimitBurst, bucket.tokens + elapsedMin * this.rateLimitPerMinute);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      throw new SwarmError("RATE_LIMITED", `Rate limit exceeded for "${callerName}"`, 429);
    }
    bucket.tokens -= 1;
  }

  private appendMessageInternal(
    swarmId: string,
    roster: RosterFile,
    input: {
      agent: string;
      text: string;
      kind: "post" | "brief" | "control";
      channel?: string;
      request_id?: string;
      control?: ChannelControl;
    },
  ): { msg: BoardMessage; duplicate: boolean; allMessages: BoardMessage[] } {
    const existing = this.store.readBoard(swarmId);
    if (input.request_id) {
      const dup = existing.find((m) => m.request_id === input.request_id);
      if (dup) {
        return { msg: dup, duplicate: true, allMessages: existing };
      }
    }

    const head = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    const now = new Date();
    const ch = normalizeChannel(input.channel);
    const msg: BoardMessage = {
      seq: head + 1,
      agent: input.agent,
      text: input.text,
      time: formatBoardTime(now),
      ts: now.getTime(),
      kind: input.kind,
      ...(ch !== MAIN_CHANNEL ? { channel: ch } : {}),
      ...(input.request_id ? { request_id: input.request_id } : {}),
      ...(input.control ? { control: input.control } : {}),
    };

    this.store.appendBoardMessage(swarmId, msg);
    const allMessages = [...existing, msg];

    if (input.control) {
      this.boardEpoch.set(swarmId, (this.boardEpoch.get(swarmId) ?? 1) + 1);
    }

    const sender = roster.members[input.agent];
    if (sender && !input.control && sender.last_read_seq === head) {
      sender.last_read_seq = msg.seq;
      sender.updated_at = now.toISOString();
    }

    return { msg, duplicate: false, allMessages };
  }

  private emitStreamEvent(event: SwarmStreamEvent): void {
    this.emit("event", event);
  }

  public setPlan(swarmId: string, plan: PlanJson): void {
    this.ensureSwarm(swarmId);
    this.store.writePlan(swarmId, plan);
    this.emitStreamEvent({ type: "plan_update", swarm_id: swarmId, plan });
  }

  public setMemberState(
    swarmId: string,
    memberName: string,
    state: MemberRecord["state"],
    activity?: string,
  ): MemberRecord {
    const roster = this.ensureSwarm(swarmId);
    const member = roster.members[memberName];
    if (!member) {
      throw new SwarmError("UNKNOWN_MEMBER", `Member "${memberName}" not found`, 404);
    }
    member.state = state;
    if (activity !== undefined) member.activity = activity;
    member.updated_at = new Date().toISOString();
    this.store.writeRoster(swarmId, roster);
    const snap = this.buildMemberSnapshot(swarmId, member, roster, this.store.readBoard(swarmId));
    this.emitStreamEvent({ type: "member_update", swarm_id: swarmId, member: snap });
    return member;
  }

  public quotaPause(swarmId: string, memberName: string, errorSummary: string): void {
    const roster = this.ensureSwarm(swarmId);
    const member = roster.members[memberName];
    if (!member || member.killed) return;
    member.state = "waiting";
    member.quota_paused = true;
    member.quota_error = errorSummary;
    member.activity = "Paused: quota exhausted";
    member.updated_at = new Date().toISOString();
    this.store.writeRoster(swarmId, roster);
    this.store.appendConversationStep(swarmId, member.conversation_id, {
      ts: new Date().toISOString(),
      role: "system",
      content: `Quota paused on model ${member.model}: ${errorSummary}`,
      error: errorSummary,
    });
    const snap = this.buildMemberSnapshot(swarmId, member, roster, this.store.readBoard(swarmId));
    this.emitStreamEvent({ type: "member_update", swarm_id: swarmId, member: snap });
  }

  public runParkGuard(swarmId: string, memberName: string): { blocked: boolean; message?: string; head: number } {
    const roster = this.ensureSwarm(swarmId);
    const member = this.getCaller(roster, memberName);
    const messages = this.store.readBoard(swarmId);
    const head = messages.length > 0 ? messages[messages.length - 1].seq : 0;

    const unseenSeq = findUnseenDirectMention(messages, member, member.last_read_seq);
    if (unseenSeq !== null && unseenSeq > member.last_park_blocked_seq) {
      member.last_park_blocked_seq = head;
      member.updated_at = new Date().toISOString();
      this.store.writeRoster(swarmId, roster);
      const notice = `You have unread @mentions since #${member.last_read_seq} (first at #${unseenSeq}); read the board before stopping.`;
      this.store.appendConversationStep(swarmId, member.conversation_id, {
        ts: new Date().toISOString(),
        role: "system",
        content: notice,
      });
      return { blocked: true, message: notice, head };
    }
    return { blocked: false, head };
  }

  public dispatchSwarm(swarmId: string, callerName: string, params: SwarmActionParams): Record<string, unknown> {
    const roster = this.ensureSwarm(swarmId);
    const caller = this.getCaller(roster, callerName);

    switch (params.action) {
      case "status":
        return this.handleStatus(swarmId, roster);
      case "models":
        return {
          models: this.models.listModels(Boolean(params.all)),
          current_model: caller.model,
        };
      case "add":
        return this.handleAdd(swarmId, roster, caller, params);
      case "model":
        return this.handleModel(swarmId, roster, caller, params);
      case "kill":
        return this.handleKill(swarmId, roster, caller, params);
      case "title":
        return this.handleTitle(swarmId, roster, caller, params);
      case "channel":
        return this.handleChannel(swarmId, roster, caller, params);
      default:
        throw new SwarmError("INVALID_ACTION", `Unsupported swarm action "${String(params.action)}"`, 400);
    }
  }

  private handleStatus(swarmId: string, roster: RosterFile): Record<string, unknown> {
    const messages = this.store.readBoard(swarmId);
    const head = messages.length > 0 ? messages[messages.length - 1].seq : 0;
    const channels = channelRegistry(messages);
    const members = this.sortMembers(Object.values(roster.members)).map((m) => {
      const snap = this.buildMemberSnapshot(swarmId, m, roster, messages);
      return {
        name: snap.name,
        role: snap.role,
        state: snap.state,
        model: snap.model,
        added_by: snap.added_by,
        workspace_mode: snap.workspace_mode,
        workspace: snap.workspace,
        channels: snap.channels,
        unread: snap.unread,
        wake_mode: snap.wake_mode,
        wait_since: snap.wait_since,
        quota_paused: snap.quota_paused,
      };
    });

    return {
      swarm_id: roster.swarm_id,
      title: roster.title,
      open_board: this.openBoardUrl(swarmId),
      head,
      ...(channels.length > 0 ? { channels } : {}),
      members,
    };
  }

  private handleAdd(
    swarmId: string,
    roster: RosterFile,
    caller: MemberRecord,
    params: SwarmActionParams,
  ): Record<string, unknown> {
    if (!params.name) {
      throw new SwarmError("INVALID_PARAMS", "add requires name", 400);
    }
    if (!params.brief || !params.brief.trim()) {
      throw new SwarmError("INVALID_PARAMS", "add requires a non-empty brief", 400);
    }
    if (params.n !== undefined && params.tasks !== undefined && params.tasks.length > 0) {
      throw new SwarmError("INVALID_PARAMS", "n and tasks are mutually exclusive", 400);
    }

    const targets: Array<{ name: string; brief: string }> = [];
    if (params.tasks && params.tasks.length > 0) {
      for (let i = 0; i < params.tasks.length; i++) {
        targets.push({
          name: `${params.name}-${i + 1}`,
          brief: `${params.brief.trim()}\n\nAssigned slice:\n${params.tasks[i]}`,
        });
      }
    } else if (params.n !== undefined && params.n > 1) {
      if (!Number.isInteger(params.n) || params.n < 1) {
        throw new SwarmError("INVALID_PARAMS", "n must be a positive integer", 400);
      }
      for (let i = 1; i <= params.n; i++) {
        targets.push({ name: `${params.name}-${i}`, brief: params.brief.trim() });
      }
    } else {
      targets.push({ name: params.name, brief: params.brief.trim() });
    }

    for (const t of targets) {
      const err = validateWorkerName(t.name);
      if (err) throw new SwarmError("INVALID_NAME", err, 400);
      if (roster.members[t.name]) {
        const existing = roster.members[t.name];
        if (existing.killed) {
          throw new SwarmError(
            "NAME_RETIRED",
            `Worker name "${t.name}" was killed and cannot be reused; pick a new name such as "${t.name}-2"`,
            409,
          );
        }
        throw new SwarmError("NAME_EXISTS", `Worker "${t.name}" already exists`, 409);
      }
    }

    const existingLiveTaskWorkers = Object.values(roster.members).filter(
      (m) => !m.killed && m.role === "worker",
    ).length;
    const newTaskWorkers = targets.filter((t) => detectMemberRole(t.name) === "worker").length;
    if (existingLiveTaskWorkers + newTaskWorkers > this.maxLiveWorkers) {
      throw new SwarmError(
        "MAX_WORKERS_EXCEEDED",
        `Adding ${newTaskWorkers} worker(s) would exceed maxLiveWorkers (${this.maxLiveWorkers})`,
        400,
      );
    }

    const resolvedModel = params.model
      ? this.models.assertQuotaAvailable(params.model)
      : this.models.resolveModel(caller.model);

    const existingMessages = this.store.readBoard(swarmId);
    const registry = channelRegistry(existingMessages);
    const channelMap = new Map(registry.map((c) => [c.name, c]));

    let assignedChannels: string[] | null = null;
    if (params.channels !== undefined) {
      const dedup = new Set<string>();
      for (const ch of params.channels) {
        if (ch === MAIN_CHANNEL) {
          throw new SwarmError("INVALID_CHANNEL", `"main" is implicit and cannot be passed in channels`, 400);
        }
        const meta = channelMap.get(ch);
        if (!meta) {
          throw new SwarmError("UNKNOWN_CHANNEL", `Channel "${ch}" does not exist`, 404);
        }
        if (meta.archived) {
          throw new SwarmError("CHANNEL_ARCHIVED", `Channel "${ch}" is archived`, 400);
        }
        dedup.add(ch);
      }
      assignedChannels = Array.from(dedup);
    } else if (caller.role !== "coordinator") {
      assignedChannels = Array.isArray(caller.channels) ? [...caller.channels] : null;
    }

    let forkSource: MemberRecord | null = null;
    if (params.fork) {
      const src = roster.members[params.fork];
      if (!src) {
        throw new SwarmError("UNKNOWN_FORK_SOURCE", `Fork source "${params.fork}" not found`, 404);
      }
      forkSource = src;
    }

    const wsMode: WorkspaceMode = params.workspace ?? "inherit";
    const createdWorkspaces: Array<{ mode: WorkspaceMode; wsPath: string; name: string }> = [];
    const added: Array<{
      name: string;
      model: string;
      workspace: string;
      workspace_mode: WorkspaceMode;
      channels: string[];
    }> = [];
    const briefSeqs: number[] = [];

    try {
      const now = new Date().toISOString();
      const swarmDir = this.store.swarmDir(swarmId);

      for (const t of targets) {
        const wsPath = provisionWorkspace(wsMode, caller.workspace, swarmId, t.name, swarmDir);
        createdWorkspaces.push({ mode: wsMode, wsPath, name: t.name });

        const role = detectMemberRole(t.name);
        const convId = `conv-${t.name}-${crypto.randomBytes(4).toString("hex")}`;
        this.store.memberArtifactsDir(swarmId, convId);

        if (forkSource) {
          this.store.forkConversation(swarmId, forkSource.conversation_id, convId);
          this.store.appendConversationStep(swarmId, convId, {
            ts: now,
            role: "system",
            content: `Forked from ${forkSource.name}. Your roster name is "${t.name}".`,
          });
        }

        const storedChannels =
          role === "narrator" || role === "monitor" ? null : assignedChannels;
        const briefChannel =
          storedChannels && storedChannels.length > 0 ? storedChannels[0] : MAIN_CHANNEL;

        const { msg } = this.appendMessageInternal(swarmId, roster, {
          agent: caller.name,
          text: `@${t.name} ${t.brief}`,
          kind: "brief",
          channel: briefChannel,
        });
        briefSeqs.push(msg.seq);

        this.store.appendConversationStep(swarmId, convId, {
          ts: now,
          role: "user",
          content: `@${t.name} ${t.brief}`,
        });

        const member: MemberRecord = {
          name: t.name,
          conversation_id: convId,
          role,
          added_by: caller.name,
          model: resolvedModel.id,
          state: "working",
          wake_mode: "working",
          wait_since: msg.seq,
          last_read_seq: msg.seq,
          last_nudged_seq: msg.seq,
          last_park_blocked_seq: 0,
          killed: false,
          channels: storedChannels,
          workspace_mode: wsMode,
          workspace: wsPath,
          ...(forkSource ? { forked_from: forkSource.name } : {}),
          activity: "Starting assigned brief",
          created_at: now,
          updated_at: now,
        };

        roster.members[t.name] = member;
        const eff = effectiveChannels(role, storedChannels, t.name);
        added.push({
          name: t.name,
          model: member.model,
          workspace: wsPath,
          workspace_mode: wsMode,
          channels: eff.length > 0 ? eff : [MAIN_CHANNEL],
        });
      }

      this.store.writeRoster(swarmId, roster);
      const allMessages = this.store.readBoard(swarmId);
      const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;

      for (const seq of briefSeqs) {
        const m = allMessages.find((x) => x.seq === seq);
        if (m) {
          this.emitStreamEvent({
            type: "message",
            swarm_id: swarmId,
            seq: m.seq,
            message: this.processMessage(m, roster, allMessages),
          });
        }
      }
      for (const a of added) {
        const rec = roster.members[a.name];
        this.emitStreamEvent({
          type: "member_update",
          swarm_id: swarmId,
          member: this.buildMemberSnapshot(swarmId, rec, roster, allMessages),
        });
      }

      return {
        ok: true,
        added,
        brief_seqs: briefSeqs,
        head,
        open_board: this.openBoardUrl(swarmId),
      };
    } catch (err) {
      for (const cw of createdWorkspaces) {
        try {
          cleanupWorkspace(cw.mode, cw.wsPath, caller.workspace, swarmId, cw.name);
        } catch {
          // best effort rollback
        }
      }
      throw err;
    }
  }

  private handleModel(
    swarmId: string,
    roster: RosterFile,
    caller: MemberRecord,
    params: SwarmActionParams,
  ): Record<string, unknown> {
    if (!params.model) {
      throw new SwarmError("INVALID_PARAMS", "model action requires target model", 400);
    }
    const resolved = this.models.assertQuotaAvailable(params.model);
    const targetKey = params.name ?? caller.name;
    const targets = this.resolveTargetMembers(roster, targetKey, caller, true, true);

    if (targets.length === 0) {
      throw new SwarmError("NO_TARGETS", `No eligible live members matched "${targetKey}"`, 404);
    }

    const now = new Date().toISOString();
    const switched: string[] = [];
    const allMessages = this.store.readBoard(swarmId);
    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;

    for (const target of targets) {
      this.assertCanControl(caller, target, true);
      if (target.killed || target.state === "killed") {
        throw new SwarmError("MEMBER_KILLED", `Cannot switch model of killed member "${target.name}"`, 400);
      }
      if (target.name !== caller.name && target.state === "working") {
        throw new SwarmError(
          "MEMBER_BUSY",
          `Cannot switch model of "${target.name}" while working; wait until waiting or stopped`,
          409,
        );
      }
    }

    for (const target of targets) {
      const wasQuotaPaused = Boolean(target.quota_paused);
      target.model = resolved.id;
      target.quota_paused = false;
      target.quota_error = undefined;
      target.updated_at = now;

      this.store.appendConversationStep(swarmId, target.conversation_id, {
        ts: now,
        role: "system",
        content: `Your model was switched to ${resolved.id}. Resume any unfinished work.`,
      });

      if (wasQuotaPaused || target.state === "stopped" || target.state === "waiting") {
        target.state = "working";
        target.activity = `Resuming on ${resolved.id}`;
        this.wake.notifyMember(swarmId, target.name, {
          swarmId,
          member: target.name,
          reason: "model_switch",
          head,
        });
      }
      switched.push(target.name);
    }

    this.store.writeRoster(swarmId, roster);
    for (const name of switched) {
      this.emitStreamEvent({
        type: "member_update",
        swarm_id: swarmId,
        member: this.buildMemberSnapshot(swarmId, roster.members[name], roster, allMessages),
      });
    }

    return { ok: true, switched, model: resolved.id };
  }

  private handleKill(
    swarmId: string,
    roster: RosterFile,
    caller: MemberRecord,
    params: SwarmActionParams,
  ): Record<string, unknown> {
    if (!params.name) {
      throw new SwarmError("INVALID_PARAMS", "kill requires name", 400);
    }
    if (params.name === "coordinator") {
      throw new SwarmError("FORBIDDEN", "Cannot kill coordinator", 403);
    }

    const targets = this.resolveTargetMembers(roster, params.name, caller, false, false);
    for (const target of targets) {
      if (target.role === "coordinator") {
        throw new SwarmError("FORBIDDEN", "Cannot kill coordinator", 403);
      }
      this.assertCanControl(caller, target, false);
    }

    const allMessages = this.store.readBoard(swarmId);
    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;
    const preservedScreenshots = boardScreenshotPaths(allMessages, roster.members);
    const now = new Date().toISOString();
    const killed: string[] = [];
    const warnings: string[] = [];
    const orphanedHelpers: string[] = [];

    for (const target of targets) {
      if (target.killed) continue;
      target.killed = true;
      target.state = "killed";
      target.wake_mode = "";
      target.activity = "Killed";
      target.updated_at = now;

      this.wake.notifyMember(swarmId, target.name, {
        swarmId,
        member: target.name,
        reason: "killed",
        head,
      });

      const originWs = roster.members[target.added_by]?.workspace ?? roster.members.coordinator.workspace;
      const cleanup = cleanupWorkspace(
        target.workspace_mode,
        target.workspace,
        originWs,
        swarmId,
        target.name,
      );
      if (cleanup.warning) warnings.push(`${target.name}: ${cleanup.warning}`);

      this.store.cleanupArtifactsExcept(swarmId, target.conversation_id, preservedScreenshots);

      for (const m of Object.values(roster.members)) {
        if (!m.killed && m.added_by === target.name) {
          orphanedHelpers.push(m.name);
        }
      }

      killed.push(target.name);
    }

    this.store.writeRoster(swarmId, roster);
    for (const name of killed) {
      this.emitStreamEvent({
        type: "member_update",
        swarm_id: swarmId,
        member: this.buildMemberSnapshot(swarmId, roster.members[name], roster, allMessages),
      });
    }

    return {
      ok: true,
      killed,
      orphaned_helpers: orphanedHelpers,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  private handleTitle(
    swarmId: string,
    roster: RosterFile,
    caller: MemberRecord,
    params: SwarmActionParams,
  ): Record<string, unknown> {
    if (caller.role !== "coordinator") {
      throw new SwarmError("FORBIDDEN", "Only coordinator can set swarm title", 403);
    }
    const title = params.title?.trim();
    if (!title) {
      throw new SwarmError("INVALID_PARAMS", "title must be a non-empty string", 400);
    }
    roster.title = title;
    this.store.writeRoster(swarmId, roster);
    this.emitStreamEvent({ type: "title_update", swarm_id: swarmId, title });
    return { ok: true, title };
  }

  private handleChannel(
    swarmId: string,
    roster: RosterFile,
    caller: MemberRecord,
    params: SwarmActionParams,
  ): Record<string, unknown> {
    const op = params.op;
    if (!op) {
      throw new SwarmError("INVALID_PARAMS", "channel action requires op", 400);
    }

    const existingMessages = this.store.readBoard(swarmId);
    const registry = channelRegistry(existingMessages);
    const channelMap = new Map(registry.map((c) => [c.name, c]));

    if (op === "list") {
      const members = Object.values(roster.members).filter((m) => !m.killed);
      const list = [
        {
          name: MAIN_CHANNEL,
          topic: "Default swarm channel",
          created_by: "coordinator",
          archived: false,
          subscribers: members.length,
        },
        ...registry.map((c) => ({
          ...c,
          subscribers: members.filter((m) => {
            const eff = effectiveChannels(m.role, m.channels, m.name);
            return eff.includes(ALL_CHANNELS) || eff.includes(c.name);
          }).length,
        })),
      ];
      return { ok: true, channels: list };
    }

    const chName = params.channel?.trim();
    if (!chName) {
      throw new SwarmError("INVALID_PARAMS", `channel op "${op}" requires channel name`, 400);
    }

    if (op === "create") {
      const err = validateChannelName(chName);
      if (err) throw new SwarmError("INVALID_CHANNEL", err, 400);
      if (channelMap.has(chName)) {
        throw new SwarmError("CHANNEL_EXISTS", `Channel "${chName}" already exists`, 409);
      }
      const topic = params.topic?.trim() ?? "";
      const control: ChannelControl = { op: "create", channel: chName, topic };
      const { msg, allMessages } = this.appendMessageInternal(swarmId, roster, {
        agent: caller.name,
        text: `Created channel #${chName}${topic ? `: ${topic}` : ""}`,
        kind: "control",
        channel: MAIN_CHANNEL,
        control,
      });
      const updatedChannels = channelRegistry(allMessages);
      roster.channels = updatedChannels;
      this.store.writeRoster(swarmId, roster);
      this.emitStreamEvent({ type: "channel_update", swarm_id: swarmId, channels: updatedChannels });
      return { ok: true, channel: chName, topic, seq: msg.seq };
    }

    if (op === "archive") {
      if (chName === MAIN_CHANNEL) {
        throw new SwarmError("FORBIDDEN", `Cannot archive "main" channel`, 400);
      }
      const meta = channelMap.get(chName);
      if (!meta) {
        throw new SwarmError("UNKNOWN_CHANNEL", `Channel "${chName}" does not exist`, 404);
      }
      if (meta.archived) {
        return { ok: true, channel: chName, archived: true };
      }
      const control: ChannelControl = { op: "archive", channel: chName };
      const { msg, allMessages } = this.appendMessageInternal(swarmId, roster, {
        agent: caller.name,
        text: `Archived channel #${chName}`,
        kind: "control",
        channel: MAIN_CHANNEL,
        control,
      });
      const updatedChannels = channelRegistry(allMessages);
      roster.channels = updatedChannels;
      this.store.writeRoster(swarmId, roster);
      this.emitStreamEvent({ type: "channel_update", swarm_id: swarmId, channels: updatedChannels });
      return { ok: true, channel: chName, archived: true, seq: msg.seq };
    }

    if (op === "subscribe" || op === "unsubscribe") {
      if (chName === MAIN_CHANNEL) {
        throw new SwarmError("INVALID_CHANNEL", `Cannot ${op} "main" channel`, 400);
      }
      const meta = channelMap.get(chName);
      if (!meta) {
        throw new SwarmError("UNKNOWN_CHANNEL", `Channel "${chName}" does not exist`, 404);
      }
      if (meta.archived) {
        throw new SwarmError("CHANNEL_ARCHIVED", `Channel "${chName}" is archived`, 400);
      }

      const targetKey = params.name ?? caller.name;
      const targets = this.resolveTargetMembers(roster, targetKey, caller, true, false);
      for (const t of targets) {
        if (t.killed) {
          throw new SwarmError("MEMBER_KILLED", `Member "${t.name}" is killed`, 400);
        }
        this.assertCanControl(caller, t, true);
      }

      const prev: Record<string, string[] | null> = {};
      const next: Record<string, string[] | null> = {};
      const movedNames: string[] = [];

      for (const t of targets) {
        prev[t.name] = Array.isArray(t.channels) ? [...t.channels] : null;
        const base = Array.isArray(t.channels) ? [...t.channels] : [];
        if (op === "subscribe") {
          if (!base.includes(chName)) base.push(chName);
          t.channels = base;
        } else {
          t.channels = base.filter((c) => c !== chName);
        }
        next[t.name] = [...t.channels];
        t.updated_at = new Date().toISOString();
        movedNames.push(t.name);
      }

      const control: ChannelControl = {
        op,
        channel: chName,
        members: movedNames,
        prev,
        next,
      };
      const { msg, allMessages } = this.appendMessageInternal(swarmId, roster, {
        agent: caller.name,
        text: `${op === "subscribe" ? "Subscribed" : "Unsubscribed"} ${movedNames.join(", ")} ${op === "subscribe" ? "to" : "from"} #${chName}`,
        kind: "control",
        channel: MAIN_CHANNEL,
        control,
      });

      this.store.writeRoster(swarmId, roster);
      for (const name of movedNames) {
        this.emitStreamEvent({
          type: "member_update",
          swarm_id: swarmId,
          member: this.buildMemberSnapshot(swarmId, roster.members[name], roster, allMessages),
        });
      }
      return { ok: true, op, channel: chName, members: movedNames, seq: msg.seq };
    }

    throw new SwarmError("INVALID_PARAMS", `Unknown channel op "${String(op)}"`, 400);
  }

  public dispatchPostMessage(
    swarmId: string,
    callerName: string,
    params: PostMessageParams,
  ): Record<string, unknown> {
    const roster = this.ensureSwarm(swarmId);
    const caller = this.getCaller(roster, callerName);

    if (!params.text || !params.text.trim()) {
      throw new SwarmError("INVALID_PARAMS", "text is required", 400);
    }

    const parsed = parseMentions(params.text);
    if (parsed.hasAtHashMain) {
      throw new SwarmError(
        "INVALID_MENTION",
        "@#main is not allowed; use @all to address everyone",
        400,
      );
    }

    const existingMessages = this.store.readBoard(swarmId);
    const registry = channelRegistry(existingMessages);
    const channelMap = new Map(registry.map((c) => [c.name, c]));

    let targetChannel: string;
    if (params.channel !== undefined && params.channel !== "") {
      targetChannel = params.channel;
      if (targetChannel !== MAIN_CHANNEL) {
        const meta = channelMap.get(targetChannel);
        if (!meta) {
          throw new SwarmError("UNKNOWN_CHANNEL", `Channel "${targetChannel}" does not exist`, 404);
        }
        if (meta.archived) {
          throw new SwarmError("CHANNEL_ARCHIVED", `Channel "${targetChannel}" is archived`, 400);
        }
      }
    } else {
      const callerStored = Array.isArray(caller.channels) ? caller.channels : [];
      const firstActive = callerStored.find((c) => {
        const m = channelMap.get(c);
        return m && !m.archived;
      });
      targetChannel = firstActive ?? MAIN_CHANNEL;
    }

    this.checkRateLimit(swarmId, caller.name);

    const { msg, duplicate, allMessages } = this.appendMessageInternal(swarmId, roster, {
      agent: caller.name,
      text: params.text,
      kind: "post",
      channel: targetChannel,
      request_id: params.request_id,
    });

    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;

    if (!duplicate) {
      const woken = this.wake.evaluateMessage(swarmId, msg, roster, allMessages);
      const now = new Date().toISOString();
      for (const w of woken) {
        const target = roster.members[w.member];
        if (target && !target.killed) {
          target.state = "working";
          target.wake_mode = "working";
          target.last_nudged_seq = msg.seq;
          target.activity = w.revived ? "Revived by board post" : "Woken by board post";
          target.updated_at = now;
        }
      }
      this.store.writeRoster(swarmId, roster);

      const processed = this.processMessage(msg, roster, allMessages);
      this.emitStreamEvent({
        type: "message",
        swarm_id: swarmId,
        seq: msg.seq,
        message: processed,
      });
      for (const w of woken) {
        const rec = roster.members[w.member];
        if (rec) {
          this.emitStreamEvent({
            type: "member_update",
            swarm_id: swarmId,
            member: this.buildMemberSnapshot(swarmId, rec, roster, allMessages),
          });
        }
      }

      return {
        seq: msg.seq,
        channel: normalizeChannel(msg.channel),
        head,
        mentions: processed.mentions,
        via_channel: processed.via_channel,
        all: processed.all,
        done: parsed.isDone,
        stall: parsed.isStall,
        woken: woken.map((w) => w.member),
      };
    }

    const processed = this.processMessage(msg, roster, allMessages);
    return {
      seq: msg.seq,
      channel: normalizeChannel(msg.channel),
      head,
      duplicate: true,
      mentions: processed.mentions,
      via_channel: processed.via_channel,
      all: processed.all,
    };
  }

  public dispatchReadBoard(
    swarmId: string,
    callerName: string,
    params: ReadBoardParams = {},
  ): Record<string, unknown> {
    const roster = this.ensureSwarm(swarmId);
    const caller = this.getCaller(roster, callerName);
    const allMessages = this.store.readBoard(swarmId);
    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;

    if (params.status) {
      const liveMembers = this.sortMembers(
        Object.values(roster.members).filter((m) => !m.killed && m.state !== "killed"),
      );
      const killedCount = Object.values(roster.members).length - liveMembers.length;
      const tailFromSeq = allMessages.length > 0 ? allMessages[0].seq : 0;

      const rows = liveMembers.map((m) => {
        let lastPost: BoardMessage | null = null;
        for (let i = allMessages.length - 1; i >= 0; i--) {
          if (countsUnread(allMessages[i]) && allMessages[i].agent === m.name) {
            lastPost = allMessages[i];
            break;
          }
        }
        const parkedOn =
          m.state === "waiting" && (m.wake_mode === "mentions" || m.wake_mode === "anything")
            ? `${m.wake_mode} after #${m.wait_since}`
            : "—";
        const eff = effectiveChannels(m.role, m.channels, m.name);
        return {
          name: m.name,
          role: m.role,
          state: m.state,
          parked_on: parkedOn,
          read: `#${m.last_read_seq}`,
          last_post: lastPost ? `#${lastPost.seq} (${lastPost.time})` : "—",
          channels: eff.length > 0 ? eff : [MAIN_CHANNEL],
        };
      });

      return {
        head,
        killed: killedCount,
        tail_from_seq: tailFromSeq,
        members: rows,
      };
    }

    const isActiveAt = buildActiveAt(allMessages);
    const callerChannelsAt = buildChannelsAt(caller.name, caller.role, caller.channels, allMessages);
    const filterChannel = params.channel;

    const visibleMessages = allMessages.filter((msg) => {
      if (filterChannel === ALL_CHANNELS) return true;
      if (filterChannel) {
        return normalizeChannel(msg.channel) === filterChannel;
      }
      return seesIn(caller.name, callerChannelsAt(msg.seq), msg, isActiveAt);
    });

    let selected: BoardMessage[];
    if (Array.isArray(params.seqs)) {
      const wanted = new Set(params.seqs);
      selected = allMessages.filter((m) => wanted.has(m.seq));
    } else {
      const limit = Math.max(1, Math.min(200, params.limit ?? 20));
      if (params.since !== undefined) {
        selected = visibleMessages.filter((m) => m.seq > params.since!).slice(0, limit);
      } else {
        selected = visibleMessages.slice(-limit);
      }
    }

    const budgeted: BoardMessage[] = [];
    let bytes = 2;
    let truncated = false;
    for (const msg of selected) {
      const serialized = JSON.stringify(msg);
      const nextBytes = bytes + Buffer.byteLength(serialized, "utf8") + 1;
      if (budgeted.length > 0 && nextBytes > this.readBoardMaxBytes) {
        truncated = true;
        break;
      }
      budgeted.push(msg);
      bytes = nextBytes;
    }

    if (!filterChannel && !Array.isArray(params.seqs) && budgeted.length > 0) {
      const maxReturned = budgeted[budgeted.length - 1].seq;
      if (maxReturned > caller.last_read_seq) {
        caller.last_read_seq = maxReturned;
        caller.updated_at = new Date().toISOString();
        this.store.writeRoster(swarmId, roster);
      }
    }

    return {
      messages: budgeted,
      head,
      truncated,
    };
  }

  public async dispatchSwarmWait(
    swarmId: string,
    callerName: string,
    params: SwarmWaitParams,
    opts?: { block?: boolean; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const roster = this.ensureSwarm(swarmId);
    const caller = this.getCaller(roster, callerName);

    const since = Math.max(0, Math.floor(params.since ?? 0));
    const mentionsOnly = params.mentions_only !== false;
    const allMessages = this.store.readBoard(swarmId);
    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;

    caller.wait_since = since;
    caller.wake_mode = mentionsOnly ? "mentions" : "anything";
    caller.updated_at = new Date().toISOString();

    const existing = findFirstConcerning(allMessages, caller, since, mentionsOnly);
    if (existing) {
      this.store.writeRoster(swarmId, roster);
      return {
        woke: true,
        reason: "unread_concerning",
        head,
        first_seq: existing.seq,
      };
    }

    caller.state = "waiting";
    caller.activity = `Waiting (${caller.wake_mode} after #${since})`;
    this.store.writeRoster(swarmId, roster);
    this.emitStreamEvent({
      type: "member_update",
      swarm_id: swarmId,
      member: this.buildMemberSnapshot(swarmId, caller, roster, allMessages),
    });

    if (!opts?.block) {
      return {
        parked: true,
        wake_mode: caller.wake_mode,
        since,
        head,
      };
    }

    const signal: WakeSignal = await this.wake.waitForWake(
      swarmId,
      caller.name,
      since,
      mentionsOnly,
      { signal: opts.signal, timeoutMs: opts.timeoutMs },
    );

    const latestMessages = this.store.readBoard(swarmId);
    const latestHead = latestMessages.length > 0 ? latestMessages[latestMessages.length - 1].seq : 0;

    if (signal.reason === "timeout" || signal.reason === "aborted") {
      return {
        woke: false,
        parked: true,
        reason: signal.reason,
        since,
        head: latestHead,
      };
    }

    return {
      woke: true,
      reason: signal.reason,
      seq: signal.seq ?? latestHead,
      head: latestHead,
    };
  }

  private sortMembers(members: MemberRecord[]): MemberRecord[] {
    return [...members].sort((a, b) => {
      if (a.name === "coordinator") return -1;
      if (b.name === "coordinator") return 1;
      return a.name.localeCompare(b.name);
    });
  }

  public processMessage(
    msg: BoardMessage,
    roster: RosterFile,
    allMessages: BoardMessage[],
  ): ProcessedMessage {
    const isActiveAt = buildActiveAt(allMessages);
    const parsed = parseMentions(msg.text);
    const matchedMembers: string[] = [];
    const viaChannelMembers: string[] = [];
    const viaChannelSet = new Set<string>();

    if (countsUnread(msg)) {
      for (const m of Object.values(roster.members)) {
        if (m.name === msg.agent) continue;
        if (parsed.tokens.some((tok) => matchesMemberToken(tok, m.name))) {
          matchedMembers.push(m.name);
        }
        const channelsAt = buildChannelsAt(m.name, m.role, m.channels, allMessages);
        const eff = channelsAt(msg.seq);
        const res = mentionsIn(m.name, eff, msg, isActiveAt);
        if (res.viaChannels.length > 0) {
          for (const ch of res.viaChannels) viaChannelSet.add(ch);
          viaChannelMembers.push(m.name);
        }
      }
    }

    return {
      seq: msg.seq,
      agent: msg.agent,
      text: msg.text,
      time: msg.time,
      ts: parseBoardTs(msg),
      kind: msg.kind ?? (msg.control ? "control" : "post"),
      channel: normalizeChannel(msg.channel),
      ...(msg.control ? { control: msg.control } : {}),
      mentions: matchedMembers,
      via_channel: Array.from(viaChannelSet),
      all: parsed.hasAll,
    };
  }

  private buildMemberSnapshot(
    swarmId: string,
    member: MemberRecord,
    roster: RosterFile,
    allMessages: BoardMessage[],
  ): MemberSnapshot {
    const isActiveAt = buildActiveAt(allMessages);
    const channelsAt = buildChannelsAt(member.name, member.role, member.channels, allMessages);
    let posts = 0;
    let lastPostSeq: number | null = null;
    let lastPostTime: string | null = null;
    let unread = 0;

    for (const msg of allMessages) {
      if (!countsUnread(msg)) continue;
      if (msg.agent === member.name) {
        posts++;
        lastPostSeq = msg.seq;
        lastPostTime = msg.time;
      } else if (msg.seq > member.last_read_seq) {
        if (seesIn(member.name, channelsAt(msg.seq), msg, isActiveAt)) {
          unread++;
        }
      }
    }

    const steps = this.store.readConversation(swarmId, member.conversation_id).length;
    const eff = effectiveChannels(member.role, member.channels, member.name);

    return {
      name: member.name,
      conversation_id: member.conversation_id,
      role: member.role,
      model: member.model,
      status: member.state,
      state: member.state,
      added_by: member.added_by,
      wake_mode: member.wake_mode,
      wait_since: member.wait_since,
      last_read_seq: member.last_read_seq,
      unread,
      posts,
      lastPostSeq,
      lastPostTime,
      steps,
      activity: member.activity ?? "",
      killed: member.killed,
      workspace_mode: member.workspace_mode,
      workspace: member.workspace,
      channels: eff.length > 0 ? eff : [MAIN_CHANNEL],
      failure: member.quota_error ?? null,
      quota_paused: Boolean(member.quota_paused),
      quota_error: member.quota_error ?? null,
    };
  }

  private computeEdges(processed: ProcessedMessage[], roster: RosterFile): MentionEdge[] {
    const map = new Map<string, MentionEdge>();
    const allNames = Object.keys(roster.members);

    const bump = (from: string, to: string, direct: boolean, viaAll: boolean) => {
      if (from === to) return;
      const key = `${from}->${to}`;
      let edge = map.get(key);
      if (!edge) {
        edge = { from, to, count: 0, direct: 0, viaAll: 0 };
        map.set(key, edge);
      }
      edge.count++;
      if (direct) edge.direct++;
      if (viaAll) edge.viaAll++;
    };

    for (const msg of processed) {
      if (msg.kind === "control") continue;
      const directSet = new Set(msg.mentions);
      for (const target of directSet) {
        bump(msg.agent, target, true, false);
      }
      if (msg.all) {
        for (const name of allNames) {
          if (name !== msg.agent && !directSet.has(name)) {
            bump(msg.agent, name, false, true);
          }
        }
      }
    }

    return Array.from(map.values());
  }

  private computeSystemAttention(members: MemberSnapshot[]): SystemAttentionItem[] {
    const items: SystemAttentionItem[] = [];
    for (const m of members) {
      if (m.killed) continue;
      if (m.quota_paused) {
        items.push({
          id: `quota-${m.name}`,
          kind: "quota",
          severity: "high",
          member: m.name,
          title: `${m.name} paused on quota`,
          why: m.quota_error ?? `Model ${m.model} quota exhausted`,
        });
      }
    }
    return items;
  }

  public getSnapshot(
    swarmId: string,
    opts: {
      member?: string;
      etag?: string;
      omitRaw?: boolean;
      tail?: number;
      since?: number;
      known?: number;
      rosterKey?: string;
      viewKey?: string;
    } = {},
  ): SwarmSnapshot | { swarm: string; member: string | null; unchanged: true; etag: string } {
    const roster = this.ensureSwarm(swarmId);
    const allMessages = this.store.readBoard(swarmId);
    const head = allMessages.length > 0 ? allMessages[allMessages.length - 1].seq : 0;
    const channels = channelRegistry(allMessages);
    const processed = allMessages.map((m) => this.processMessage(m, roster, allMessages));
    const members = this.sortMembers(Object.values(roster.members)).map((m) =>
      this.buildMemberSnapshot(swarmId, m, roster, allMessages),
    );
    const edges = this.computeEdges(processed, roster);
    const planRes = this.store.readPlan(swarmId);
    const viewRes = this.store.readView(swarmId);
    const frames: ViewFrame[] =
      viewRes.json?.reel?.frames && viewRes.json.reel.frames.length > 0
        ? viewRes.json.reel.frames
        : extractPostedFrames(allMessages, roster.members);
    const systemAttention = this.computeSystemAttention(members);

    const epoch = this.boardEpoch.get(swarmId) ?? 1;
    const rosterKey = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          epoch,
          members: members.map((m) => [m.name, m.killed, m.channels]),
          channels,
        }),
      )
      .digest("hex")
      .slice(0, 16);

    const viewKey = crypto
      .createHash("sha256")
      .update(JSON.stringify({ plan: planRes.plan, view: viewRes.json, hasHtml: Boolean(viewRes.html) }))
      .digest("hex")
      .slice(0, 16);

    const etag = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          swarmId,
          member: opts.member ?? null,
          title: roster.title,
          head,
          rosterKey,
          viewKey,
          members: members.map((m) => [
            m.name,
            m.state,
            m.model,
            m.last_read_seq,
            m.posts,
            m.steps,
            m.quota_paused,
            m.activity,
          ]),
          frames: frames.map((f) => [f.path, f.seq]),
          systemAttention,
        }),
      )
      .digest("hex")
      .slice(0, 32);

    if (opts.etag && opts.etag === etag) {
      return {
        swarm: swarmId,
        member: opts.member ?? null,
        unchanged: true,
        etag,
      };
    }

    const viewer = opts.member ? roster.members[opts.member] : roster.members.coordinator;
    let firstUnreadSeq: number | null = null;
    if (viewer) {
      const firstUnread = processed.find(
        (m) => m.kind !== "control" && m.agent !== viewer.name && m.seq > viewer.last_read_seq,
      );
      firstUnreadSeq = firstUnread?.seq ?? null;
    }

    let messagesOut = processed;
    let delta: boolean | undefined;
    let sinceOut: number | undefined;
    let messagesOffset: number | undefined;
    let pinnedMessages: ProcessedMessage[] | undefined;

    const canDelta =
      opts.since !== undefined &&
      opts.known !== undefined &&
      opts.rosterKey !== undefined &&
      opts.rosterKey === rosterKey &&
      opts.known >= 0 &&
      opts.known <= processed.length &&
      (opts.known === 0
        ? opts.since === 0
        : processed[opts.known - 1]?.seq === opts.since) &&
      !processed.slice(opts.known).some((m) => m.kind === "control");

    if (canDelta) {
      delta = true;
      sinceOut = opts.since;
      messagesOut = processed.slice(opts.known!);
    } else if (opts.tail && opts.tail > 0 && processed.length > opts.tail) {
      messagesOffset = processed.length - opts.tail;
      messagesOut = processed.slice(messagesOffset);
      const omitted = processed.slice(0, messagesOffset);
      pinnedMessages = omitted.filter((m) => m.kind === "brief");
    }

    const viewObj =
      viewRes.json || viewRes.html || viewRes.jsonError || viewRes.htmlError
        ? {
            json: viewRes.json,
            html: viewRes.html,
            ...(viewRes.jsonError ? { jsonError: viewRes.jsonError } : {}),
            ...(viewRes.htmlError ? { htmlError: viewRes.htmlError } : {}),
          }
        : null;

    const snap: SwarmSnapshot = {
      id: swarmId,
      swarm: swarmId,
      member: opts.member ?? null,
      title: roster.title,
      etag,
      head,
      rosterKey,
      viewKey,
      firstUnreadSeq,
      ...(delta ? { delta, since: sinceOut } : {}),
      ...(messagesOffset !== undefined ? { messagesOffset, pinnedMessages } : {}),
      members,
      messages: messagesOut,
      edges,
      channels,
      frames,
      plan: planRes.plan,
      view: viewObj,
      systemAttention,
      builtinOverview: true,
    };

    if (!opts.omitRaw) {
      snap.raw = {
        members: this.store.readRosterRaw(swarmId),
        board: this.store.readBoardRaw(swarmId),
        plan: planRes.raw,
        view: viewRes.rawJson,
      };
    }

    return snap;
  }

  public getMessagePage(
    swarmId: string,
    opts: { before: number; beforeSeq: number; rosterKey: string; limit?: number; fromSeq?: number },
  ): Record<string, unknown> {
    const roster = this.ensureSwarm(swarmId);
    const allMessages = this.store.readBoard(swarmId);
    const processed = allMessages.map((m) => this.processMessage(m, roster, allMessages));
    const channels = channelRegistry(allMessages);
    const members = this.sortMembers(Object.values(roster.members)).map((m) =>
      this.buildMemberSnapshot(swarmId, m, roster, allMessages),
    );
    const epoch = this.boardEpoch.get(swarmId) ?? 1;
    const currentRosterKey = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          epoch,
          members: members.map((m) => [m.name, m.killed, m.channels]),
          channels,
        }),
      )
      .digest("hex")
      .slice(0, 16);

    if (opts.rosterKey !== currentRosterKey) {
      return { stale: true };
    }
    if (opts.before <= 0 || opts.before > processed.length) {
      return { stale: true };
    }
    if (processed[opts.before]?.seq !== opts.beforeSeq && processed[opts.before - 1]?.seq !== opts.beforeSeq) {
      return { stale: true };
    }

    const limit = Math.max(1, Math.min(200, opts.limit ?? 200));
    let offset = Math.max(0, opts.before - limit);

    if (opts.fromSeq !== undefined) {
      const idx = processed.findIndex((m) => m.seq === opts.fromSeq);
      if (idx === -1) return { notFound: true };
      offset = Math.min(offset, idx);
    }

    return {
      swarm: swarmId,
      rosterKey: currentRosterKey,
      offset,
      before: opts.before,
      totalMessages: processed.length,
      messages: processed.slice(offset, opts.before),
    };
  }

  public getRawFiles(swarmId: string): {
    swarm: string;
    raw: { members: string; board: string; plan: string | null; view: string | null };
  } {
    this.ensureSwarm(swarmId);
    const planRes = this.store.readPlan(swarmId);
    const viewRes = this.store.readView(swarmId);
    return {
      swarm: swarmId,
      raw: {
        members: this.store.readRosterRaw(swarmId),
        board: this.store.readBoardRaw(swarmId),
        plan: planRes.raw,
        view: viewRes.rawJson,
      },
    };
  }

  public resolveFrame(swarmId: string, targetPath: string): ValidatedFrame | null {
    const roster = this.ensureSwarm(swarmId);
    const allMessages = this.store.readBoard(swarmId);
    const viewRes = this.store.readView(swarmId);
    const frames = extractPostedFrames(allMessages, roster.members);
    const allowed = new Set<string>(frames.map((f) => f.path));
    if (viewRes.json?.reel?.frames) {
      for (const f of viewRes.json.reel.frames) {
        if (f.path) allowed.add(f.path);
      }
    }
    const roots = [this.store.artifactsDir(swarmId), ...this.extraFrameRoots];
    return validateFramePath(targetPath, allowed, roots);
  }
}
