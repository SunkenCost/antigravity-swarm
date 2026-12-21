import { EventEmitter } from "node:events";
import type { BoardMessage, MemberRecord, RosterFile } from "./types.js";
import {
  ALL_CHANNELS,
  buildActiveAt,
  buildChannelsAt,
  countsUnread,
  MAIN_CHANNEL,
  mentionsIn,
  normalizeChannel,
} from "./mentions.js";

export interface WakeSignal {
  swarmId: string;
  member: string;
  reason: "mention" | "channel_post" | "model_switch" | "killed" | "timeout" | "aborted";
  seq?: number;
  head: number;
}

interface PendingWaiter {
  swarmId: string;
  member: string;
  since: number;
  mentionsOnly: boolean;
  resolve: (signal: WakeSignal) => void;
  cleanup: () => void;
}

export function isConcerningMessage(
  msg: BoardMessage,
  member: MemberRecord,
  effectiveSetAtSeq: string[],
  isChannelActiveAt: (channel: string, seq: number) => boolean,
  mentionsOnly: boolean,
): { concerning: boolean; reason: "mention" | "channel_post" | null } {
  if (!countsUnread(msg)) return { concerning: false, reason: null };
  if (msg.agent === member.name) return { concerning: false, reason: null };

  const mResult = mentionsIn(member.name, effectiveSetAtSeq, msg, isChannelActiveAt);
  if (mResult.matched) {
    return { concerning: true, reason: "mention" };
  }

  if (!mentionsOnly) {
    const ch = normalizeChannel(msg.channel);
    if (
      ch === MAIN_CHANNEL ||
      effectiveSetAtSeq.includes(ALL_CHANNELS) ||
      effectiveSetAtSeq.includes(ch)
    ) {
      return { concerning: true, reason: "channel_post" };
    }
  }

  return { concerning: false, reason: null };
}

export function findFirstConcerning(
  messages: BoardMessage[],
  member: MemberRecord,
  since: number,
  mentionsOnly: boolean,
): { seq: number; reason: "mention" | "channel_post" } | null {
  const isActiveAt = buildActiveAt(messages);
  const channelsAt = buildChannelsAt(member.name, member.role, member.channels, messages);

  for (const msg of messages) {
    if (msg.seq <= since) continue;
    const eff = channelsAt(msg.seq);
    const check = isConcerningMessage(msg, member, eff, isActiveAt, mentionsOnly);
    if (check.concerning && check.reason) {
      return { seq: msg.seq, reason: check.reason };
    }
  }
  return null;
}

export function findUnseenDirectMention(
  messages: BoardMessage[],
  member: MemberRecord,
  afterSeq: number,
): number | null {
  const isActiveAt = buildActiveAt(messages);
  const channelsAt = buildChannelsAt(member.name, member.role, member.channels, messages);

  for (const msg of messages) {
    if (msg.seq <= afterSeq) continue;
    if (!countsUnread(msg) || msg.agent === member.name) continue;
    const eff = channelsAt(msg.seq);
    const res = mentionsIn(member.name, eff, msg, isActiveAt);
    if (res.matched) {
      return msg.seq;
    }
  }
  return null;
}

export class WakeEngine extends EventEmitter {
  private readonly waiters = new Map<string, Set<PendingWaiter>>();

  private key(swarmId: string, member: string): string {
    return `${swarmId}::${member}`;
  }

  public waitForWake(
    swarmId: string,
    member: string,
    since: number,
    mentionsOnly: boolean,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WakeSignal> {
    return new Promise<WakeSignal>((resolve) => {
      const k = this.key(swarmId, member);
      let set = this.waiters.get(k);
      if (!set) {
        set = new Set();
        this.waiters.set(k, set);
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        waiter.cleanup();
        resolve({ swarmId, member, reason: "aborted", head: since });
      };

      const waiter: PendingWaiter = {
        swarmId,
        member,
        since,
        mentionsOnly,
        resolve,
        cleanup: () => {
          if (timer) clearTimeout(timer);
          if (opts?.signal) {
            opts.signal.removeEventListener("abort", onAbort);
          }
          set?.delete(waiter);
          if (set && set.size === 0) {
            this.waiters.delete(k);
          }
        },
      };

      if (opts?.signal) {
        if (opts.signal.aborted) {
          resolve({ swarmId, member, reason: "aborted", head: since });
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (opts?.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          waiter.cleanup();
          resolve({ swarmId, member, reason: "timeout", head: since });
        }, opts.timeoutMs);
        timer.unref?.();
      }

      set.add(waiter);
    });
  }

  public evaluateMessage(
    swarmId: string,
    msg: BoardMessage,
    roster: RosterFile,
    allMessages: BoardMessage[],
  ): Array<{ member: string; reason: "mention" | "channel_post"; revived: boolean }> {
    if (!countsUnread(msg)) return [];
    const isActiveAt = buildActiveAt(allMessages);
    const woken: Array<{ member: string; reason: "mention" | "channel_post"; revived: boolean }> = [];

    for (const member of Object.values(roster.members)) {
      if (member.killed || member.state === "killed") continue;
      if (member.name === msg.agent) continue;

      const channelsAt = buildChannelsAt(member.name, member.role, member.channels, allMessages);
      const eff = channelsAt(msg.seq);

      const mentionsOnly = member.wake_mode !== "anything";
      const check = isConcerningMessage(msg, member, eff, isActiveAt, mentionsOnly);

      if (check.concerning && check.reason) {
        if (member.state === "waiting" || member.state === "stopped") {
          const revived = member.state === "stopped";
          woken.push({ member: member.name, reason: check.reason, revived });
          this.notifyMember(swarmId, member.name, {
            swarmId,
            member: member.name,
            reason: check.reason,
            seq: msg.seq,
            head: msg.seq,
          });
        }
      }
    }

    return woken;
  }

  public notifyMember(swarmId: string, member: string, signal: WakeSignal): void {
    const k = this.key(swarmId, member);
    const set = this.waiters.get(k);
    if (set) {
      for (const waiter of Array.from(set)) {
        if (
          signal.reason === "model_switch" ||
          signal.reason === "killed" ||
          (signal.seq !== undefined && signal.seq > waiter.since)
        ) {
          waiter.cleanup();
          waiter.resolve(signal);
        }
      }
    }
    this.emit("wake", signal);
  }

  public pendingCount(swarmId: string, member?: string): number {
    if (member) {
      return this.waiters.get(this.key(swarmId, member))?.size ?? 0;
    }
    let total = 0;
    for (const [k, set] of this.waiters.entries()) {
      if (k.startsWith(`${swarmId}::`)) total += set.size;
    }
    return total;
  }
}
