import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SwarmError,
  type BoardMessage,
  type ConversationStep,
  type PlanJson,
  type RosterFile,
  type ViewJson,
} from "./types.js";

export const MAX_PLAN_BYTES = 64 * 1024;
export const MAX_VIEW_JSON_BYTES = 64 * 1024;
export const MAX_VIEW_HTML_BYTES = 64 * 1024;

export interface SwarmSummary {
  swarm_id: string;
  title: string;
  head: number;
  member_count: number;
  active_count: number;
  updated_at: string;
}

export class FileStore {
  public readonly dataDir: string;
  public readonly swarmsRoot: string;
  private readonly lastGoodPlan = new Map<string, PlanJson>();
  private readonly lastGoodViewJson = new Map<string, ViewJson>();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.swarmsRoot = path.join(this.dataDir, "swarms");
    fs.mkdirSync(this.swarmsRoot, { recursive: true });
  }

  public swarmDir(swarmId: string): string {
    if (!swarmId || /[/\\]|\.\./.test(swarmId)) {
      throw new SwarmError("INVALID_SWARM_ID", `Invalid swarm ID "${swarmId}"`, 400);
    }
    return path.join(this.swarmsRoot, swarmId);
  }

  public boardPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "board.jsonl");
  }

  public membersPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "members.json");
  }

  public planPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "plan.json");
  }

  public viewJsonPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "view.json");
  }

  public viewHtmlPath(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "view.html");
  }

  public conversationsDir(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "conversations");
  }

  public conversationPath(swarmId: string, conversationId: string): string {
    return path.join(this.conversationsDir(swarmId), `${conversationId}.jsonl`);
  }

  public artifactsDir(swarmId: string): string {
    return path.join(this.swarmDir(swarmId), "artifacts");
  }

  public memberArtifactsDir(swarmId: string, conversationId: string): string {
    const dir = path.join(this.artifactsDir(swarmId), conversationId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  public swarmExists(swarmId: string): boolean {
    try {
      return fs.existsSync(this.membersPath(swarmId));
    } catch {
      return false;
    }
  }

  public ensureSwarmDirs(swarmId: string): string {
    const dir = this.swarmDir(swarmId);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(this.conversationsDir(swarmId), { recursive: true });
    fs.mkdirSync(this.artifactsDir(swarmId), { recursive: true });
    fs.mkdirSync(path.join(dir, "workspaces"), { recursive: true });
    if (!fs.existsSync(this.boardPath(swarmId))) {
      fs.writeFileSync(this.boardPath(swarmId), "", "utf8");
    }
    return dir;
  }

  public readRoster(swarmId: string): RosterFile {
    const p = this.membersPath(swarmId);
    if (!fs.existsSync(p)) {
      throw new SwarmError("SWARM_NOT_FOUND", `Swarm "${swarmId}" not found`, 404);
    }
    const raw = fs.readFileSync(p, "utf8");
    return JSON.parse(raw) as RosterFile;
  }

  public readRosterRaw(swarmId: string): string {
    const p = this.membersPath(swarmId);
    if (!fs.existsSync(p)) {
      throw new SwarmError("SWARM_NOT_FOUND", `Swarm "${swarmId}" not found`, 404);
    }
    return fs.readFileSync(p, "utf8");
  }

  public writeRoster(swarmId: string, roster: RosterFile): void {
    this.ensureSwarmDirs(swarmId);
    roster.updated_at = new Date().toISOString();
    const target = this.membersPath(swarmId);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(roster, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, target);
  }

  public readBoard(swarmId: string): BoardMessage[] {
    const p = this.boardPath(swarmId);
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, "utf8");
    if (!raw.trim()) return [];
    const messages: BoardMessage[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        messages.push(JSON.parse(trimmed) as BoardMessage);
      } catch {
        continue;
      }
    }
    return messages;
  }

  public readBoardRaw(swarmId: string): string {
    const p = this.boardPath(swarmId);
    if (!fs.existsSync(p)) return "";
    return fs.readFileSync(p, "utf8");
  }

  public appendBoardMessage(swarmId: string, msg: BoardMessage): void {
    this.ensureSwarmDirs(swarmId);
    const line = JSON.stringify(msg) + "\n";
    fs.appendFileSync(this.boardPath(swarmId), line, "utf8");
  }

  public readPlan(swarmId: string): { plan: PlanJson | null; raw: string | null; error?: string } {
    const p = this.planPath(swarmId);
    if (!fs.existsSync(p)) return { plan: null, raw: null };
    try {
      const stat = fs.statSync(p);
      if (stat.size > MAX_PLAN_BYTES) {
        return {
          plan: this.lastGoodPlan.get(swarmId) ?? null,
          raw: null,
          error: `plan.json exceeds ${MAX_PLAN_BYTES} bytes`,
        };
      }
      const raw = fs.readFileSync(p, "utf8");
      const parsed = JSON.parse(raw) as PlanJson;
      this.lastGoodPlan.set(swarmId, parsed);
      return { plan: parsed, raw };
    } catch (err) {
      return {
        plan: this.lastGoodPlan.get(swarmId) ?? null,
        raw: null,
        error: err instanceof Error ? err.message : "Invalid plan.json",
      };
    }
  }

  public writePlan(swarmId: string, plan: PlanJson): void {
    const serialized = JSON.stringify(plan, null, 2) + "\n";
    if (Buffer.byteLength(serialized, "utf8") > MAX_PLAN_BYTES) {
      throw new SwarmError(
        "PLAN_TOO_LARGE",
        `plan.json exceeds maximum size of ${MAX_PLAN_BYTES} bytes`,
        400,
      );
    }
    this.ensureSwarmDirs(swarmId);
    const target = this.planPath(swarmId);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, serialized, "utf8");
    fs.renameSync(tmp, target);
    this.lastGoodPlan.set(swarmId, plan);
  }

  public readView(swarmId: string): {
    json: ViewJson | null;
    html: string | null;
    rawJson: string | null;
    jsonError?: string;
    htmlError?: string;
  } {
    let json: ViewJson | null = null;
    let rawJson: string | null = null;
    let jsonError: string | undefined;
    const jp = this.viewJsonPath(swarmId);
    if (fs.existsSync(jp)) {
      try {
        const stat = fs.statSync(jp);
        if (stat.size > MAX_VIEW_JSON_BYTES) {
          json = this.lastGoodViewJson.get(swarmId) ?? null;
          jsonError = `view.json exceeds ${MAX_VIEW_JSON_BYTES} bytes`;
        } else {
          rawJson = fs.readFileSync(jp, "utf8");
          json = JSON.parse(rawJson) as ViewJson;
          this.lastGoodViewJson.set(swarmId, json);
        }
      } catch (err) {
        json = this.lastGoodViewJson.get(swarmId) ?? null;
        jsonError = err instanceof Error ? err.message : "Invalid view.json";
      }
    }

    let html: string | null = null;
    let htmlError: string | undefined;
    const hp = this.viewHtmlPath(swarmId);
    if (fs.existsSync(hp)) {
      try {
        const stat = fs.statSync(hp);
        if (stat.size > MAX_VIEW_HTML_BYTES) {
          htmlError = `view.html exceeds ${MAX_VIEW_HTML_BYTES} bytes`;
        } else {
          html = fs.readFileSync(hp, "utf8");
        }
      } catch (err) {
        htmlError = err instanceof Error ? err.message : "Failed to read view.html";
      }
    }

    return { json, html, rawJson, jsonError, htmlError };
  }

  public appendConversationStep(
    swarmId: string,
    conversationId: string,
    step: ConversationStep,
  ): void {
    this.ensureSwarmDirs(swarmId);
    const p = this.conversationPath(swarmId, conversationId);
    fs.appendFileSync(p, JSON.stringify(step) + "\n", "utf8");
  }

  public readConversation(swarmId: string, conversationId: string): ConversationStep[] {
    const p = this.conversationPath(swarmId, conversationId);
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, "utf8");
    const steps: ConversationStep[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        steps.push(JSON.parse(trimmed) as ConversationStep);
      } catch {
        continue;
      }
    }
    return steps;
  }

  public forkConversation(
    swarmId: string,
    sourceConversationId: string,
    targetConversationId: string,
  ): number {
    this.ensureSwarmDirs(swarmId);
    const src = this.conversationPath(swarmId, sourceConversationId);
    const dst = this.conversationPath(swarmId, targetConversationId);
    if (!fs.existsSync(src)) {
      fs.writeFileSync(dst, "", "utf8");
      return 0;
    }
    const content = fs.readFileSync(src, "utf8");
    fs.writeFileSync(dst, content, "utf8");
    return content.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  }

  public cleanupArtifactsExcept(
    swarmId: string,
    conversationId: string,
    preservedPaths: Set<string>,
  ): void {
    const dir = path.join(this.artifactsDir(swarmId), conversationId);
    if (!fs.existsSync(dir)) return;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (!Array.from(preservedPaths).some((p) => p.toLowerCase().startsWith(full.toLowerCase() + path.sep))) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } else {
        const keep = Array.from(preservedPaths).some(
          (p) => path.resolve(p).toLowerCase() === full.toLowerCase(),
        );
        if (!keep) {
          fs.rmSync(full, { force: true });
        }
      }
    }
  }

  public listSwarms(): SwarmSummary[] {
    if (!fs.existsSync(this.swarmsRoot)) return [];
    const dirs = fs.readdirSync(this.swarmsRoot, { withFileTypes: true });
    const results: SwarmSummary[] = [];

    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const swarmId = d.name;
      if (!this.swarmExists(swarmId)) continue;
      try {
        const roster = this.readRoster(swarmId);
        const msgs = this.readBoard(swarmId);
        const members = Object.values(roster.members);
        const head = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
        const activeCount = members.filter((m) => !m.killed && m.state === "working").length;
        results.push({
          swarm_id: roster.swarm_id,
          title: roster.title,
          head,
          member_count: members.length,
          active_count: activeCount,
          updated_at: roster.updated_at ?? roster.created_at,
        });
      } catch {
        continue;
      }
    }

    results.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return results;
  }
}
