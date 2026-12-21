export type MemberRole = "coordinator" | "worker" | "narrator" | "monitor";
export type MemberState = "waiting" | "working" | "stopped" | "killed";
export type WakeMode = "mentions" | "anything" | "working" | "";
export type WorkspaceMode = "inherit" | "share" | "branch";

export interface ChannelControl {
  op: "create" | "archive" | "subscribe" | "unsubscribe";
  channel: string;
  topic?: string;
  members?: string[];
  prev?: Record<string, string[] | null>;
  next?: Record<string, string[] | null>;
}

export interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  ts?: number;
  kind?: "post" | "brief" | "control";
  channel?: string;
  request_id?: string;
  control?: ChannelControl;
}

export interface ChannelMeta {
  name: string;
  topic: string;
  created_by: string;
  archived: boolean;
}

export interface MemberRecord {
  name: string;
  conversation_id: string;
  role: MemberRole;
  added_by: string;
  model: string;
  state: MemberState;
  wake_mode: WakeMode;
  wait_since: number;
  last_read_seq: number;
  last_nudged_seq: number;
  last_park_blocked_seq: number;
  killed: boolean;
  channels: string[] | null;
  workspace_mode: WorkspaceMode;
  workspace: string;
  forked_from?: string;
  quota_paused?: boolean;
  quota_error?: string;
  activity?: string;
  created_at: string;
  updated_at: string;
}

export interface RosterFile {
  swarm_id: string;
  title: string;
  created_at: string;
  updated_at?: string;
  channels?: ChannelMeta[];
  members: Record<string, MemberRecord>;
}

export interface PlanThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface PlanJson {
  goal?: {
    title: string;
    line?: string;
  };
  tasks?: Record<string, string>;
  threads?: PlanThread[];
}

export interface ViewFrame {
  path: string;
  seq: number;
  caption: string;
  agent?: string;
}

export interface ViewJson {
  version?: number;
  as_of_seq?: number;
  updated_at?: string;
  headline?: string;
  goal?: { title: string; line?: string };
  running_summary?: string;
  phase?: { label: string; index: number; total: number };
  threads?: unknown[];
  workstreams?: Array<{
    id: string;
    title: string;
    owners?: string[];
    state: "queued" | "active" | "blocked" | "review" | "done" | "failed";
    note?: string;
    refs?: number[];
    actions?: unknown[];
    progress?: number;
  }>;
  attention?: Array<{
    id: string;
    kind: "decision" | "failure" | "review" | "stuck" | "quota" | "error" | "fyi";
    severity: "high" | "med" | "low";
    title: string;
    why?: string;
    refs?: number[];
    actions?: unknown[];
  }>;
  milestones?: Array<{ id: string; text: string; refs?: number[] }>;
  risks?: Array<{ id: string; text: string; refs?: number[] }>;
  now?: Record<string, string>;
  reel?: { frames: ViewFrame[] };
  feedback_ack?: { through_seq: number; text: string };
}

export interface ConversationStep {
  ts: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_name?: string;
  tool_args?: Record<string, unknown>;
  tool_result?: unknown;
  error?: string;
}

export interface ModelInfo {
  id: string;
  display_name: string;
  provider: string;
  suggested: boolean;
  quota_remaining: number;
  quota_resets: string;
  quota_note: string;
}

export interface ProcessedMessage {
  seq: number;
  agent: string;
  text: string;
  time: string;
  ts: number;
  kind: "post" | "brief" | "control";
  channel: string;
  control?: ChannelControl;
  mentions: string[];
  via_channel: string[];
  all: boolean;
}

export interface MemberSnapshot {
  name: string;
  conversation_id: string;
  role: MemberRole;
  model: string;
  status: MemberState;
  state: MemberState;
  added_by: string;
  wake_mode: WakeMode;
  wait_since: number;
  last_read_seq: number;
  unread: number;
  posts: number;
  lastPostSeq: number | null;
  lastPostTime: string | null;
  steps: number;
  activity: string;
  killed: boolean;
  workspace_mode: WorkspaceMode;
  workspace: string;
  channels: string[];
  failure: string | null;
  quota_paused: boolean;
  quota_error: string | null;
}

export interface MentionEdge {
  from: string;
  to: string;
  count: number;
  direct: number;
  viaAll: number;
}

export interface SystemAttentionItem {
  id: string;
  kind: "stuck" | "error" | "quota";
  severity: "high" | "med" | "low";
  member: string;
  title: string;
  why: string;
}

export interface SwarmSnapshot {
  id: string;
  swarm: string;
  member: string | null;
  title: string;
  etag: string;
  head: number;
  rosterKey: string;
  viewKey: string;
  firstUnreadSeq: number | null;
  delta?: boolean;
  since?: number;
  messagesOffset?: number;
  pinnedMessages?: ProcessedMessage[];
  members: MemberSnapshot[];
  messages: ProcessedMessage[];
  edges: MentionEdge[];
  channels: ChannelMeta[];
  frames: ViewFrame[];
  plan: PlanJson | null;
  view: {
    json: ViewJson | null;
    html: string | null;
    jsonError?: string;
    htmlError?: string;
  } | null;
  systemAttention: SystemAttentionItem[];
  builtinOverview: boolean;
  raw?: {
    members: string;
    board: string;
    plan: string | null;
    view: string | null;
  };
}

export type SwarmStreamEvent =
  | { type: "snapshot"; swarm_id: string; head: number; data: SwarmSnapshot }
  | { type: "message"; swarm_id: string; seq: number; message: ProcessedMessage }
  | { type: "member_update"; swarm_id: string; member: MemberSnapshot }
  | { type: "channel_update"; swarm_id: string; channels: ChannelMeta[] }
  | { type: "plan_update"; swarm_id: string; plan: PlanJson | null }
  | { type: "title_update"; swarm_id: string; title: string }
  | { type: "heartbeat"; ts: number };

export class SwarmError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = "SwarmError";
    this.code = code;
    this.statusCode = statusCode;
  }
}
