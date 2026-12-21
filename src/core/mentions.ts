import type { BoardMessage, ChannelMeta, MemberRole } from "./types.js";

export const MAIN_CHANNEL = "main";
export const ALL_CHANNELS = "*";

export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
export const SHARD_PREFIX_RE = /^(.+)-\d+$/;
export const ROLE_AUTO_RE = /^(narrator|monitor)(?:-\d+)?$/;
export const NAME_RUNE_RE = /[\p{L}\p{Nd}_-]/u;

export const RESERVED_WORKER_NAMES = new Set(["all", "coordinator"]);
export const RESERVED_CHANNEL_NAMES = new Set(["main", "all", "here"]);

export function validateWorkerName(name: string): string | null {
  if (!name || typeof name !== "string") return "Worker name is required";
  if (!WORKER_NAME_RE.test(name)) {
    return `Invalid worker name "${name}": must match ^[a-z0-9][a-z0-9_-]{0,23}$`;
  }
  if (RESERVED_WORKER_NAMES.has(name) || name.startsWith("coordinator-")) {
    return `Worker name "${name}" is reserved`;
  }
  return null;
}

export function validateChannelName(channel: string): string | null {
  if (!channel || typeof channel !== "string") return "Channel name is required";
  if (RESERVED_CHANNEL_NAMES.has(channel)) {
    return `Channel name "${channel}" is reserved`;
  }
  if (!CHANNEL_NAME_RE.test(channel)) {
    return `Invalid channel name "${channel}": must match ^[a-z][a-z0-9-]{0,23}$`;
  }
  return null;
}

export function detectMemberRole(name: string): MemberRole {
  if (name === "coordinator") return "coordinator";
  const m = ROLE_AUTO_RE.exec(name);
  if (m) return m[1] as "narrator" | "monitor";
  return "worker";
}

export function normalizeChannel(ch?: string | null): string {
  if (!ch || ch === "") return MAIN_CHANNEL;
  return ch;
}

export function effectiveChannels(
  role: MemberRole | undefined,
  storedSet: string[] | null | undefined,
  name?: string,
): string[] {
  if (Array.isArray(storedSet)) {
    return [...storedSet];
  }
  if (
    role === "coordinator" ||
    role === "narrator" ||
    role === "monitor" ||
    (name && ROLE_AUTO_RE.test(name))
  ) {
    return [ALL_CHANNELS];
  }
  return [];
}

export function stripCodeSpans(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inFence: string | null = null;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        inFence = fenceMatch[1][0];
        continue;
      }
      out.push(stripInlineBackticks(line));
    } else {
      const closeRe = inFence === "`" ? /^`{3,}\s*$/ : /^~{3,}\s*$/;
      if (closeRe.test(trimmed)) {
        inFence = null;
      }
    }
  }
  return out.join("\n");
}

function stripInlineBackticks(line: string): string {
  let result = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < line.length && line[i + tickCount] === "`") {
        tickCount++;
      }
      const closer = "`".repeat(tickCount);
      const closeIdx = line.indexOf(closer, i + tickCount);
      if (closeIdx !== -1) {
        result += " ";
        i = closeIdx + tickCount;
        continue;
      }
      result += closer;
      i += tickCount;
      continue;
    }
    result += line[i];
    i++;
  }
  return result;
}

export interface ParsedMentions {
  tokens: string[];
  channelMentions: string[];
  hasAll: boolean;
  hasAtHashMain: boolean;
  seqRefs: number[];
  isDone: boolean;
  isStall: boolean;
}

export function parseMentions(text: string): ParsedMentions {
  const cleaned = stripCodeSpans(text);
  const lower = cleaned.toLowerCase();
  const tokens: string[] = [];
  const tokenSet = new Set<string>();
  const channelMentions: string[] = [];
  const channelSet = new Set<string>();
  let hasAll = false;
  let hasAtHashMain = false;

  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== "@") continue;
    if (i > 0 && NAME_RUNE_RE.test(lower[i - 1])) continue;

    if (lower[i + 1] === "#") {
      let j = i + 2;
      while (j < lower.length && NAME_RUNE_RE.test(lower[j])) {
        j++;
      }
      const ch = lower.slice(i + 2, j);
      if (ch === "main") {
        hasAtHashMain = true;
      } else if (
        ch &&
        !RESERVED_CHANNEL_NAMES.has(ch) &&
        CHANNEL_NAME_RE.test(ch) &&
        !channelSet.has(ch)
      ) {
        channelSet.add(ch);
        channelMentions.push(ch);
      }
      i = j - 1;
      continue;
    }

    let j = i + 1;
    while (j < lower.length && NAME_RUNE_RE.test(lower[j])) {
      j++;
    }
    const tok = lower.slice(i + 1, j);
    if (tok) {
      if (tok === "all") {
        hasAll = true;
      } else if (!tokenSet.has(tok)) {
        tokenSet.add(tok);
        tokens.push(tok);
      }
    }
    i = j - 1;
  }

  const seqRefs: number[] = [];
  const seqSet = new Set<number>();
  const seqRe = /(?:^|[^@\p{L}\p{Nd}_-])#(\d+)\b/gu;
  let m: RegExpExecArray | null;
  while ((m = seqRe.exec(cleaned)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0 && !seqSet.has(n)) {
      seqSet.add(n);
      seqRefs.push(n);
    }
  }

  const isDone = /(?:^|\s)\[done\](?:\s|$)/i.test(cleaned);
  const isStall = /(?:^|\s)\[stall\](?:\s|$)/i.test(cleaned);

  return {
    tokens,
    channelMentions,
    hasAll,
    hasAtHashMain,
    seqRefs,
    isDone,
    isStall,
  };
}

export function matchesMemberToken(token: string, memberName: string): boolean {
  const t = token.toLowerCase();
  const n = memberName.toLowerCase();
  if (t === n) return true;
  const shard = SHARD_PREFIX_RE.exec(n);
  if (shard && shard[1] === t) return true;
  return false;
}

export function countsUnread(msg: BoardMessage): boolean {
  return !msg.control && msg.kind !== "control";
}

export function channelRegistry(msgs: BoardMessage[]): ChannelMeta[] {
  const map = new Map<string, ChannelMeta>();
  for (const msg of msgs) {
    const ctl = msg.control;
    if (!ctl) continue;
    if (ctl.op === "create") {
      if (!map.has(ctl.channel)) {
        map.set(ctl.channel, {
          name: ctl.channel,
          topic: ctl.topic ?? "",
          created_by: msg.agent,
          archived: false,
        });
      }
    } else if (ctl.op === "archive") {
      const existing = map.get(ctl.channel);
      if (existing) {
        existing.archived = true;
      }
    }
  }
  return Array.from(map.values());
}

export function buildActiveAt(
  msgs: BoardMessage[],
): (channel: string, seq: number) => boolean {
  const createdAt = new Map<string, number>();
  const archivedAt = new Map<string, number>();
  for (const msg of msgs) {
    const ctl = msg.control;
    if (!ctl) continue;
    if (ctl.op === "create" && !createdAt.has(ctl.channel)) {
      createdAt.set(ctl.channel, msg.seq);
    } else if (ctl.op === "archive" && !archivedAt.has(ctl.channel)) {
      archivedAt.set(ctl.channel, msg.seq);
    }
  }
  return (channel: string, seq: number): boolean => {
    const c = createdAt.get(channel);
    if (c === undefined || seq < c) return false;
    const a = archivedAt.get(channel);
    if (a !== undefined && seq >= a) return false;
    return true;
  };
}

export function buildChannelsAt(
  memberName: string,
  role: MemberRole | undefined,
  currentStored: string[] | null | undefined,
  msgs: BoardMessage[],
): (seq: number) => string[] {
  const transitions: Array<{ seq: number; prev: string[] | null; next: string[] | null }> = [];
  for (const msg of msgs) {
    const ctl = msg.control;
    if (!ctl) continue;
    if (ctl.op === "subscribe" || ctl.op === "unsubscribe") {
      if (ctl.members?.includes(memberName)) {
        const prevVal = ctl.prev && Object.prototype.hasOwnProperty.call(ctl.prev, memberName)
          ? ctl.prev[memberName]
          : null;
        const nextVal = ctl.next && Object.prototype.hasOwnProperty.call(ctl.next, memberName)
          ? ctl.next[memberName]
          : null;
        transitions.push({ seq: msg.seq, prev: prevVal, next: nextVal });
      }
    }
  }

  return (seq: number): string[] => {
    if (transitions.length === 0) {
      return effectiveChannels(role, currentStored, memberName);
    }
    let stored: string[] | null | undefined = currentStored;
    let foundAfter = false;
    for (let i = transitions.length - 1; i >= 0; i--) {
      if (seq < transitions[i].seq) {
        stored = transitions[i].prev;
        foundAfter = true;
      } else {
        stored = transitions[i].next;
        foundAfter = true;
        break;
      }
    }
    if (!foundAfter) {
      stored = currentStored;
    }
    return effectiveChannels(role, stored, memberName);
  };
}

export function mentionsIn(
  memberName: string,
  effectiveSet: string[],
  msg: BoardMessage,
  isChannelActiveAt: (channel: string, seq: number) => boolean,
): { matched: boolean; direct: boolean; viaAll: boolean; viaChannels: string[] } {
  if (!countsUnread(msg)) {
    return { matched: false, direct: false, viaAll: false, viaChannels: [] };
  }
  const parsed = parseMentions(msg.text);
  const direct = parsed.tokens.some((tok) => matchesMemberToken(tok, memberName));
  const viaAll = parsed.hasAll;
  const viaChannels: string[] = [];
  const hasWildcard = effectiveSet.includes(ALL_CHANNELS);

  for (const ch of parsed.channelMentions) {
    if (isChannelActiveAt(ch, msg.seq) && (hasWildcard || effectiveSet.includes(ch))) {
      viaChannels.push(ch);
    }
  }

  return {
    matched: direct || viaAll || viaChannels.length > 0,
    direct,
    viaAll,
    viaChannels,
  };
}

export function seesIn(
  memberName: string,
  effectiveSet: string[],
  msg: BoardMessage,
  isChannelActiveAt: (channel: string, seq: number) => boolean,
): boolean {
  const ch = normalizeChannel(msg.channel);
  if (ch === MAIN_CHANNEL) return true;
  if (msg.agent === memberName) return true;
  if (effectiveSet.includes(ALL_CHANNELS) || effectiveSet.includes(ch)) return true;
  return mentionsIn(memberName, effectiveSet, msg, isChannelActiveAt).matched;
}
