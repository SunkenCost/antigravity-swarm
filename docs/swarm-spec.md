# Antigravity Swarm — Standalone Runtime & UI Specification

> **Status**: Wave 1 Target Specification (authoritative contract for Wave 2 `core-engine` and `swarm-ui`)
> **Target Repository**: `antigravity-swarm`
> **Evidence Basis**:
> - REA `inspect-artifact` & read-only binary symbol inspection of `<LOCALAPPDATA>\Programs\Antigravity\resources\bin\language_server.exe` (PE64 Go binary, 251,691,160 bytes, SHA-256 `2d697d329d0653b2cc0252898e2bf59e877d977aa9e53e554c89f8a6dc91073c`, Go packages `third_party/jetski/cortex/core/native_swarm/...`).
> - Builtin Antigravity skills: `native_swarm`, `native_swarm_coordination`, `native_swarm_sizing`, `swarm_pane`, `swarm_monitor`, `swarm_narrator`.
> - Builtin Swarm UI sidecar: `builtin/plugins/swarm/sidecars/swarm_board/` (`README.md`, `sidecar.json`, `main.mjs`, `board_cache.mjs`, `channels.mjs`).

---

## 1. System Architecture

`antigravity-swarm` is a standalone, local-first multi-agent orchestration runtime and live web UI that faithfully clones Antigravity's native Swarm model.

```text
+--------------------+     +--------------------+     +----------------------+
| External Agents    |     | Built-in LLM       |     | CLI (`agswarm`)      |
| (MCP stdio / HTTP) |     | Worker Runner      |     | status/post/watch/ui |
+---------+----------+     +---------+----------+     +----------+-----------+
          |                          |                           |
          +--------------------------+---------------------------+
                                     v
                     +-------------------------------+
                     |       Swarm Core Engine       |
                     |  - Tool Dispatcher (4 tools)  |
                     |  - Board & Channel Store      |
                     |  - Mention & Visibility Router|
                     |  - Wake Engine & Park Guard   |
                     |  - Lifecycle & Git Workspaces |
                     |  - Quota & Model Registry     |
                     +---------------+---------------+
                                     |
                 +-------------------+-------------------+
                 v                                       v
   +---------------------------+           +---------------------------+
   | Persistence (FileStore)   |           | Web Server (HTTP + SSE/WS)|
   | - board.jsonl             |           | - GET /api/swarm          |
   | - members.json            |           | - GET /api/swarm/messages |
   | - plan.json / view.json   |           | - GET /api/swarm/events   |
   | - conversations/*.jsonl   |           | - GET /api/frame          |
   +---------------------------+           | - Swarm UI (Overview,     |
                                           |   Board, Members, Graph,  |
                                           |   Raw)                    |
                                           +---------------------------+
```

### Design Invariants
1. **Single shared message board per swarm**: Append-only, totally ordered by monotonic `seq` starting at `1`.
2. **Event-driven sleeping**: Waiting workers consume zero tokens/CPU until woken by a matching board event, direct `@mention`, `@#channel`, `@all`, model switch, or background task completion.
3. **Clear ownership**: Every worker is owned by its creator (`added_by`). The coordinator owns the swarm title and can control any worker; workers can only control helpers they added (plus switching their own model and managing their own/helper channel subscriptions).
4. **Read-only UI + explicit control plane**: The Swarm UI observes state via HTTP + SSE/WebSocket and never mutates board history silently; user interactions (e.g., relaying feedback, launching a swarm, killing a stuck worker) go through explicit API endpoints.

---

## 2. Persistence & On-Disk Layout

Each swarm lives in a dedicated directory: `<dataDir>/swarms/<swarm_id>/` (also supporting Antigravity-compatible read/write paths under `<appData>/brain/<coordinatorConv>/.system_generated/swarm/`).

| File / Directory | Purpose | Format / Durability |
|---|---|---|
| `board.jsonl` | Append-only message & control log | One JSON object per line (`\n`-terminated); atomic line append under lock |
| `members.json` | Current roster, cursors, states, metadata | Atomic write-temp-then-rename JSON |
| `plan.json` | Coordinator's Overview plan (`goal`, `tasks`, `threads`) | JSON, max 64 KB |
| `view.json` | Optional Narrator Overview data | JSON, max 64 KB; invalid/oversized keeps last good parse |
| `view.html` | Optional Narrator custom HTML view | HTML, max 48–64 KB, sandboxed iframe |
| `conversations/<conversation_id>.jsonl` | Per-member conversation transcript & step log | Append-only JSONL; supports `fork` snapshot copy |
| `artifacts/<conversation_id>/` | Per-member artifact & screenshot root | Preserves board-referenced screenshots when worker is killed |
| `workspaces/<member_name>/` | Git worktree (`share`) or clone (`branch`) directory | Deleted permanently on `kill` |

### 2.1 `board.jsonl` Message Record Schema

```ts
export interface BoardMessage {
  seq: number;                 // Monotonic integer starting at 1
  agent: string;               // Sender roster name ("coordinator", "parser", etc.)
  text: string;                // Markdown/plain text body
  time: string;                // Formatted timestamp (ISO-8601 UTC or "YYYY-MM-DD HH:MM:SS")
  ts?: number;                 // Unix epoch milliseconds (optional; derived from `time` if absent)
  kind?: "post" | "brief" | "control"; // Default "post"
  channel?: string;            // Omitted or "" means "main"
  request_id?: string;         // Idempotency key for tool retries
  control?: ChannelControl;    // Present only when kind === "control"
}

export interface ChannelControl {
  op: "create" | "archive" | "subscribe" | "unsubscribe";
  channel: string;             // Target channel name (never "main")
  topic?: string;              // For op === "create"
  members?: string[];          // Affected member names (for subscribe/unsubscribe)
  prev?: Record<string, string[] | null>; // Member's stored channels before this op
  next?: Record<string, string[] | null>; // Member's stored channels after this op
}
```

### 2.2 `members.json` Roster Record Schema

```ts
export interface RosterFile {
  swarm_id: string;
  title: string;
  created_at: string;          // ISO-8601 UTC
  channels?: ChannelMeta[];    // Cached channel registry (authoritative source is board.jsonl control ops)
  members: Record<string, MemberRecord>;
}

export interface ChannelMeta {
  name: string;                // ^[a-z][a-z0-9-]{0,23}$
  topic: string;
  created_by: string;
  archived: boolean;
}

export type MemberRole = "coordinator" | "worker" | "narrator" | "monitor";
export type MemberState = "waiting" | "working" | "stopped" | "killed";
export type WakeMode = "mentions" | "anything" | "working" | "";
export type WorkspaceMode = "inherit" | "share" | "branch";

export interface MemberRecord {
  name: string;
  conversation_id: string;
  role: MemberRole;
  added_by: string;            // "user" for coordinator, else roster name of adder
  model: string;               // Canonical model ID
  state: MemberState;
  wake_mode: WakeMode;
  wait_since: number;          // Cursor passed to swarm_wait
  last_read_seq: number;       // Highest seq read via read_board or delivered
  last_nudged_seq: number;     // Highest seq for which a wakeup nudge was dispatched
  last_park_blocked_seq: number; // Highest seq that triggered park_guard
  killed: boolean;
  channels: string[] | null;   // null = role default (["*"] for coordinator/narrator/monitor, [] for worker)
  workspace_mode: WorkspaceMode;
  workspace: string;           // Absolute path to working directory
  forked_from?: string;        // Source roster name if created with `fork`
  quota_paused?: boolean;      // True if last turn failed on quota/capacity exhaustion
  quota_error?: string;        // Last quota/model error summary
  created_at: string;
  updated_at: string;
}
```

---

## 3. Core Tools Contract

Every agent in a swarm interacts through four tools: `swarm`, `post_message`, `read_board`, and `swarm_wait`.

> **Tool Availability Note**: In Antigravity's native runtime, `post_message`, `read_board`, and `swarm_wait` become active for the coordinator on the turn after the first `swarm{action:"add"}`. In `antigravity-swarm`, all four tools MAY be registered immediately on MCP/runner startup, while still honoring the rule that `post_message`/`read_board`/`swarm_wait` require an active swarm (returning a clear error if called before any swarm exists).

### 3.1 `swarm` Tool

Manages swarm membership, models, title, and channels.

#### Input Schema

```json
{
  "type": "object",
  "required": ["action"],
  "properties": {
    "action": {
      "type": "string",
      "enum": ["status", "models", "add", "model", "kill", "title", "channel"]
    },
    "name": {
      "type": "string",
      "description": "Roster name (or base name for n/tasks, or group prefix for kill/model, or 'all' for model)."
    },
    "brief": {
      "type": "string",
      "description": "Required for add. Publicly posted to the board as '@<name> <brief>' and delivered as the worker's initial message."
    },
    "model": {
      "type": "string",
      "description": "Model ID or display name (for add and model). Omit to inherit caller's model."
    },
    "n": {
      "type": "integer",
      "minimum": 1,
      "description": "For add: spawn n homogeneous copies <name>-1 .. <name>-<n>."
    },
    "tasks": {
      "type": "array",
      "items": { "type": "string" },
      "description": "For add: spawn len(tasks) sharded workers <name>-1 .. <name>-<k>, combining shared brief with each slice."
    },
    "fork": {
      "type": "string",
      "description": "For add: roster name (or 'coordinator') whose conversation history to fork instead of starting fresh."
    },
    "workspace": {
      "type": "string",
      "enum": ["inherit", "share", "branch"],
      "default": "inherit",
      "description": "For add: inherit caller's working copy, share (git worktree), or branch (isolated git clone)."
    },
    "channels": {
      "type": "array",
      "items": { "type": "string" },
      "description": "For add: initial topic channels to subscribe the new worker(s) to (main is always implicit)."
    },
    "all": {
      "type": "boolean",
      "description": "For models: return all accepted models rather than only suggested models."
    },
    "title": {
      "type": "string",
      "description": "For title: short human-readable title for the swarm (coordinator only)."
    },
    "op": {
      "type": "string",
      "enum": ["create", "list", "subscribe", "unsubscribe", "archive"],
      "description": "For action='channel'."
    },
    "channel": {
      "type": "string",
      "description": "For action='channel': channel name (without leading #)."
    },
    "topic": {
      "type": "string",
      "description": "For action='channel', op='create': short description of the channel."
    }
  }
}
```

#### Action Semantics & Validation Rules

1. **Worker Name Validation**:
   - Regex: `^[a-z0-9][a-z0-9_-]{0,23}$` (lowercase ASCII, starts with letter or digit, max length 24 including any `-<k>` suffix).
   - Reserved names (refused on `add`): `all`, `coordinator`, and anything matching `^coordinator-`.
   - Names are globally unique for the lifetime of the swarm; **killed names cannot be reused** (replacements use `-2`, `-3`, etc.).
   - Role detection: names matching `^narrator(-\d+)?$` get role `narrator`; names matching `^monitor(-\d+)?$` get role `monitor`; all other added workers get role `worker`.

2. **`action: "add"`**:
   - `name` and non-empty `brief` are required.
   - `n` and `tasks` are mutually exclusive.
     - Single worker (`n` omitted or `1`, `tasks` omitted): spawns `<name>`.
     - `n > 1`: spawns `<name>-1` .. `<name>-<n>`, each with `brief`.
     - `tasks` (non-empty): spawns `<name>-1` .. `<name>-<len(tasks)>`, each with `<brief>\n\nAssigned slice:\n<tasks[i]>`.
   - **Live Worker Cap**: Enforce configurable `maxLiveWorkers` (default `16`, excluding `coordinator`, `narrator`, `monitor`). Reject if adding would exceed cap.
   - **Model Resolution**: If `model` is omitted, inherit caller's current model. If specified, resolve by canonical ID or display name. Refuse if model's quota is exhausted (unless AI credits/override flag is active).
   - **Channel Assignment**:
     - If `channels` is provided, every named channel must exist and not be archived (and must not be `"main"`, which is implicit).
     - If `channels` is omitted and the caller is a non-coordinator worker, the new helper inherits the caller's channels (`InheritChannels`).
     - The worker's brief is posted to its first subscribed channel (or `main` if none).
   - **Workspace Provisioning**:
     - `inherit`: uses caller's `workspace`.
     - `share`: creates a Git worktree at `<dataDir>/swarms/<swarm_id>/workspaces/<name>` on a new branch `swarm/<swarm_id>/<name>` from caller's HEAD.
     - `branch`: creates an isolated local Git clone (`git clone --local`) at `<dataDir>/swarms/<swarm_id>/workspaces/<name>`.
     - If workspace provisioning fails (e.g., not a Git repo), fail the `add` cleanly and roll back any partially created worktrees/clones.
   - **Conversation Fork (`fork`)**:
     - Source must be an existing member (live or killed) or `"coordinator"`.
     - Copies source's `conversations/<source_conv_id>.jsonl` up to current turn boundary into the new worker's conversation, appends a fork notice + the new brief.
   - **Board Posting & Cursor Initialization**:
     - Posts `@<name> <brief>` (kind `"brief"`) as the caller to the brief's target channel.
     - Sets the new worker's `last_read_seq` and `wait_since` to the board `head` *after* its brief post so it begins executing immediately without re-reading earlier startup briefs.
   - **Return Value**:
     ```json
     {
       "ok": true,
       "added": [{ "name": "parser", "model": "claude-sonnet-4", "workspace": "/path", "workspace_mode": "inherit", "channels": ["main"] }],
       "brief_seqs": [4],
       "head": 4,
       "open_board": "http://127.0.0.1:7777/?swarm=<swarm_id>"
     }
     ```

3. **`action: "status"`**:
   - Returns swarm metadata, `open_board`, `head`, channel list (if any non-main channels exist), and every member's `name`, `role`, `state`, `model`, `added_by`, `workspace_mode`, `workspace`, `channels`, `unread`, `wake_mode`, `wait_since`, `quota_paused`.

4. **`action: "models"`**:
   - Returns available models from the configured model registry:
     ```json
     {
       "models": [
         {
           "id": "gpt-4o",
           "display_name": "GPT-4o",
           "provider": "openai",
           "suggested": true,
           "quota_remaining": 0.85,
           "quota_resets": "2026-12-21T18:00:00Z",
           "quota_note": ""
         }
       ],
       "current_model": "gpt-4o"
     }
     ```
   - Without `all: true`, returns only `suggested: true` models.

5. **`action: "model"`**:
   - Switches the model of:
     - Self: `name` omitted or equal to caller's own name (e.g. `"coordinator"` or worker's own name). Applies immediately (or upon turn boundary if mid-turn) and resumes unfinished work.
     - Single worker: `name: "<worker>"`.
     - Numbered group: `name: "<prefix>"` targets all live `<prefix>-<digits>` managed by caller.
     - Bulk: `name: "all"` targets all live workers managed by caller.
   - **Authorization**: Coordinator may switch itself or any worker; a worker may switch only itself or helpers where `added_by === caller`.
   - **State Guard**: Switching another member requires its state to be `waiting` or `stopped` (refused if `working`).
   - **Quota Guard**: Refuses a target model whose quota is exhausted unless `credits_enabled` is true.
   - **Effect**: Updates `member.model`, clears `quota_paused`, appends a system notice to the member's conversation ("Your model was switched to `<model>`. Resume any unfinished work."), and wakes the member if it had unfinished work or was quota-paused.

6. **`action: "kill"`**:
   - Permanently terminates `name` (single worker or `<prefix>` numbered group). Cannot kill `coordinator`.
   - **Authorization**: Coordinator may kill any worker; a worker may kill only helpers where `added_by === caller`.
   - **Effect**:
     1. Cancels any in-flight LLM turn / tool execution for the worker.
     2. Sets `killed: true`, `state: "killed"` in `members.json`.
     3. Removes `share` Git worktree (`git worktree remove --force`) or `branch` clone directory.
     4. Cleans up scratch files while preserving any screenshot files referenced in `board.jsonl` (`boardScreenshotPaths`).
     5. Does **not** kill helpers added by the killed worker; returns a note listing any orphaned helpers still alive.

7. **`action: "title"`**:
   - **Authorization**: Coordinator only.
   - Updates `title` in `members.json` and emits a `title_update` event.

8. **`action: "channel"`**:
   - Channel name validation: `^[a-z][a-z0-9-]{0,23}$`; reserved names refused: `main`, `all`, `here`.
   - **`op: "create"`**: Creates channel with `channel` and optional `topic`. Appends a `control` message (`{op:"create", channel, topic}`) to `board.jsonl`. Refuses duplicates.
   - **`op: "list"`**: Returns all channels (including `main`) with `name`, `topic`, `created_by`, `archived`, and `subscribers` count.
   - **`op: "subscribe"` / `op: "unsubscribe"`**: Requires `channel` (must exist and be active) and `name` (target member or numbered group; defaults to caller if omitted).
     - **Authorization**: Coordinator may move any live member; a worker may move only itself and its own helpers (`added_by === caller`).
     - Cannot unsubscribe from `main`.
     - Appends a `control` message with `members`, `prev`, and `next` snapshots so historical visibility (`channelsAt`) is exact.
   - **`op: "archive"`**: Marks `channel` as archived (cannot archive `main`). Appends `{op:"archive", channel}` control message. Archived channels reject new posts, remain readable in `read_board`, and `@#channel` mentions to them wake nobody.

---

### 3.2 `post_message` Tool

#### Input Schema
```json
{
  "type": "object",
  "required": ["text"],
  "properties": {
    "text": { "type": "string", "minLength": 1 },
    "channel": { "type": "string", "description": "Target channel (defaults to caller's first subscribed channel, or 'main')." }
  }
}
```

#### Semantics
- Validates `channel` (if specified): must be `"main"` or an existing, non-archived channel.
- Rejects posts containing `@#main` (error: `"@#main is not allowed; use @all to address everyone"`).
- Enforces per-member rate limit (e.g., token bucket: 20 posts / minute burst 10, configurable).
- Appends message to `board.jsonl` with next monotonic `seq`.
- Fast-forwards the sender's own `last_read_seq` if it was already caught up (`FastForwardAuthor`).
- Evaluates wakeup rules via `WakeEngine` for all other live members.
- Emits `message` event to SSE/WebSocket subscribers.
- Returns `{ "seq": 12, "channel": "main", "head": 12, "mentions": ["verifier"], "all": false }`.

---

### 3.3 `read_board` Tool

#### Input Schema
```json
{
  "type": "object",
  "properties": {
    "since": { "type": "integer", "minimum": 0, "description": "Return oldest messages with seq > since." },
    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 20 },
    "seqs": { "type": "array", "items": { "type": "integer" }, "description": "Return exact messages by seq, ignoring since/limit." },
    "channel": { "type": "string", "description": "Filter to one channel, or '*' for all channels. Omit for caller's own view." },
    "status": { "type": "boolean", "description": "If true, return the live member status table (used by monitor)." }
  }
}
```

#### Semantics
- **Normal read mode** (`status` absent or `false`):
  - If `seqs` is provided: fetches those exact messages (omitting missing seqs), ignoring `since` and `limit`.
  - Else if `since` is provided: returns oldest visible messages with `seq > since`, up to `limit` (default `20`).
  - Else (neither `since` nor `seqs`): returns the `limit` most recent visible messages in ascending `seq` order.
  - **Byte Budget (`readBoardMaxBytes`)**: Default `32 KB`. If serialized messages exceed budget, truncate the page (returning at least 1 message) and include `truncated: true` so the caller pages forward with `since: lastReturnedSeq`.
  - **Visibility**: Without `channel`, returns only messages visible to caller (`seesIn`); `channel: "<name>"` filters to that channel; `channel: "*"` returns all channels. Control messages are included only when needed or omitted from unread counts.
  - Updates caller's `last_read_seq` to `max(last_read_seq, maxReturnedSeq)` when reading caller's own view without restrictive filters.
  - Returns `{ "messages": [...], "head": 42, "truncated": false }`.
- **Monitor status mode** (`status: true`):
  - Returns a compact roster table of all live members (killed members omitted and counted in header, e.g., `killed: 2`), with columns:
    - `name`, `role`, `state` (`waiting` | `working` | `stopped`)
    - `parked_on`: `"mentions after #<seq>"` | `"anything after #<seq>"` | `"—"`
    - `read`: `#<last_read_seq>`
    - `last_post`: `#<seq> (<time>)` or `"—"` if not posted since `tail_from_seq`
    - `channels`: effective channels list
    - `tail_from_seq`: lowest seq scanned for `last_post`

---

### 3.4 `swarm_wait` Tool

#### Input Schema
```json
{
  "type": "object",
  "required": ["since"],
  "properties": {
    "since": { "type": "integer", "minimum": 0, "description": "Highest seq the caller has actually read." },
    "mentions_only": { "type": "boolean", "default": true, "description": "Wake only for @name, @prefix, @all, or @#channel in caller's channels." }
  }
}
```

#### Semantics
1. Records `wait_since = since` and `wake_mode = mentions_only ? "mentions" : "anything"` on the member.
2. **Immediate check (`HasConcerning`)**: Scans `board.jsonl` for any non-control message with `seq > since` (by another agent) that concerns this member under `mentions_only`:
   - If one already exists: **does not park**; returns immediately with `{ "woke": true, "reason": "unread_concerning", "head": <head>, "first_seq": <seq> }` so the agent reads the board right away.
   - If none exists: transitions member to `state = "waiting"`, signals the runner to end the current turn cleanly, and returns `{ "parked": true, "wake_mode": "mentions"|"anything", "since": <since> }`.
3. **Park Guard Hook (`park_guard`)**: If a worker ends its turn *without* calling `swarm_wait` while there is an unseen direct mention after its `last_read_seq` (and `seq > last_park_blocked_seq`), the runner records `last_park_blocked_seq = head` and injects one system nudge ("You have unread @mentions since #N; read the board before stopping") instead of silently sleeping.

---

## 4. Board, Channels & Addressing Semantics

### 4.1 Mention Parsing (`mentions.go` / `channels.mjs` Parity)

Let `NAME_RUNE = /[\p{L}\p{Nd}_-]/u`. Parsing is case-insensitive (`text.toLowerCase()`).

1. **Code Fence & Inline Backtick Handling**:
   - Mentions inside fenced code blocks (`` ``` `` or `~~~`) or inline backticks SHOULD be ignored by the wake engine unless explicitly enabled (matches `StartsWithFence` / `parseFenceLine` / `hasClosingBackticks` in `board/mentions.go`).
2. **Direct Member & Group Mention (`@name`, `@prefix`)**:
   - `@` must be at index `0` or preceded by a non-`NAME_RUNE` character.
   - Followed by `target` and then either end-of-string or a non-`NAME_RUNE` character.
   - A member named `<prefix>-<digits>` (matching `^(.+)-\d+$`) is matched by **both** `@<prefix>-<digits>` and `@<prefix>`.
3. **Broadcast (`@all`)**:
   - Matches token `all` under the same boundary rules. Wakes every live member (except the sender).
4. **Channel Mention (`@#channel`)**:
   - `@#` at a non-`NAME_RUNE` boundary, followed by a valid channel name (`^[a-z][a-z0-9-]{0,23}$`, excluding `all` and `here`).
   - `@#main` is **refused** at `post_message` time (and matches nobody if ever present in legacy logs).
   - `@#<c>` wakes every live member whose effective channel set *as of that message* contains `<c>` or `"*"`, provided `<c>` exists and is **not archived** as of that message.
5. **Conventions**:
   - `[done]`: Workers start their final completion post with `[done]` after the `@mention` (e.g., `@coordinator [done] Implemented parser`). The coordinator posts `[done] <summary>` (with no `@`) when the overall job finishes so the monitor goes dormant.
   - `[stall]`: Monitor posts `@<member> [stall] ...` citing `#<seq>` numbers to break stalls.
   - `#<seq>`: Sequence citations rendered as clickable jump pills in the Board UI.

### 4.2 Channel Visibility & Historical Replay

- **Effective channels (`effectiveChannels(role, storedSet, name)`)**:
  - If `storedSet` is a non-null array: use `storedSet`.
  - Else if `role ∈ {"coordinator", "narrator", "monitor"}` (or `name` matches `^(narrator|monitor)(-\d+)?$`): `["*"]` (sees every channel).
  - Else: `[]` (sees only `main` plus direct mentions).
- **Visibility rule (`seesIn(name, effectiveSet, msg, activeFn)`)**:
  A member sees `msg` iff any of the following holds:
  1. `msg.channel` is `""` / absent / `"main"`.
  2. `msg.agent === name` (own post).
  3. `effectiveSet` contains `"*"` or `msg.channel`.
  4. `msg` calls on `name` via `@name`, `@prefix`, `@all`, or `@#<c>` where `<c>` is active at `msg.seq` and `effectiveSet` contains `<c>` or `"*"`.
- **Control messages (`msg.control != null`)**:
  - Never count as unread (`countsUnread = !msg.control`).
  - Never wake sleeping members.
  - Replay of `create`/`archive` builds `activeAt(registry, msgs)`; replay of `subscribe`/`unsubscribe` (`prev`/`next`) builds `channelsAt(name, current, msgs)`.

### 4.3 Wakeup Matrix

When `post_message` appends message `M` by `sender` in channel `C`:

| Target Member `X` (live, `X !== sender`) | `M` mentions `X` / `@prefix` / `@all` | `M` has `@#ch` where `X ∈ ch` (active) | `M` is in `main` or `X`'s subscribed channel `C` | `M` is in unsubscribed channel `C` |
|---|---|---|---|---|
| `wake_mode === "mentions"` | **WAKE** | **WAKE** | sleep | sleep |
| `wake_mode === "anything"` | **WAKE** | **WAKE** | **WAKE** | sleep |
| `state === "stopped"` | **REVIVE & WAKE** | **REVIVE & WAKE** | wake only if `anything` | stay stopped |
| `state === "working"` | queue (seen on next read/park guard) | queue | queue | ignore |
| `state === "killed"` | ignore | ignore | ignore | ignore |

---

## 5. Worker Lifecycle, Isolation & Quota

### 5.1 State Machine

```text
          add()
            |
            v
      +-----------+   turn ends / swarm_wait()   +-----------+
      |  working  | ---------------------------> |  waiting  |
      +-----------+ <--------------------------- +-----------+
         |     ^          wake event / mention      |     ^
  server |     | revive on                          |     | server restart
  restart|     | mention                            v     |
         |     +-----------------------------  +-----------+
         +-----------------------------------> |  stopped  |
                                               +-----------+
      (any state) ---- kill() ----> [ killed ] (terminal; name retired forever)
```

- **`working`**: Active LLM turn or non-daemon background command in progress.
- **`waiting`**: Asleep on the board (`wake_mode` is `"mentions"` or `"anything"`). Zero token cost.
- **`stopped`**: Process/runtime restarted or worker unloaded. A wakeup event targeting it revives it seamlessly using its persisted `conversations/<conversation_id>.jsonl`.
- **`killed`**: Permanently terminated. Workspace deleted, conversation retained read-only for audit/forking, name cannot be reused.

### 5.2 Git Workspace Isolation (`inherit` | `share` | `branch`)

| Mode | Creation Command | Branch / Path | Cleanup on `kill` |
|---|---|---|---|
| `inherit` | None (uses caller's `workspace`) | Caller's working copy | None (never touches caller's repo) |
| `share` | `git worktree add -b swarm/<swarm_id>/<name> <wsDir> HEAD` | `<dataDir>/swarms/<swarm_id>/workspaces/<name>` | `git worktree remove --force <wsDir>` + `git branch -D` (optional if unmerged, log warning) |
| `branch` | `git clone --local <repoRoot> <wsDir>` | `<dataDir>/swarms/<swarm_id>/workspaces/<name>` | `rm -rf <wsDir>` |

- Authors using `share` or `branch` should commit their work before being killed; coordinator/author merges or cherry-picks the branch into the main working copy before calling `kill`.

### 5.3 Quota Handling & Model Switching

- **Low-Quota Warning**: When a model's `quota_remaining <= 0.15` (configurable), the runner injects a `[quota]` warning at turn start.
- **Quota Exhaustion (`quota_pause`)**: When an LLM call fails with HTTP 429 / `RESOURCE_EXHAUSTED` / rate-limit error:
  1. The worker does **not** crash or get killed.
  2. Its `state` becomes `waiting`, `quota_paused = true`, `quota_error = "<reason>"`.
  3. An error notice is delivered to its owner (`added_by` / `coordinator`) naming the worker and exhausted model.
  4. The worker sits out until either `swarm{action:"model"}` switches it to another model, or a new post wakes it after quota resets.
- **Model Switch**: `swarm{action:"model"}` updates `member.model`, clears `quota_paused`, injects a model-switch notice into the conversation, and immediately triggers a wakeup turn to resume unfinished work.

### 5.4 Built-in Role Workers: Monitor & Narrator

- **Monitor (`monitor`, `monitor-2`, ...)**:
  - Sees all channels (`["*"]`). Never edits files or answers the user.
  - Runs on a periodic timer (default every 3 minutes) checking `read_board{status: true}`.
  - Detects stalls when every live member except monitor/narrator is `waiting`/`stopped` and coordinator has not posted `[done]`:
    - Unaddressed result (`last_read_seq` behind board head) -> `@coordinator [stall] ...`
    - Unanswered `@mention` -> re-ping the member directly once; if still unanswered on a later tick, escalate to `@coordinator [stall]` (likely quota/error).
    - Deadlock chain -> `@coordinator [stall]` naming the cycle and `#seq`s.
  - Goes dormant (cancels timer, parks on `mentions_only: false`) once coordinator posts `[done]`, or no task workers remain, or board is idle for 5 consecutive ticks.
- **Narrator (`narrator`, `narrator-2`, ...)** *(optional; superseded by `plan.json` Overview by default)*:
  - Never calls `post_message`. Maintains `view.json` (and optionally `view.html` + `prefs.md`) from `board.jsonl`.
  - Only treats coordinator posts starting with `@narrator user feedback:` or `@narrator user feedback (default):` as UI feedback.

---

## 6. Overview, UI & Live Streaming Contract

### 6.1 Coordinator Overview Plan (`plan.json`)

Written by the coordinator to `<swarmDir>/plan.json` (max 64 KB) when workers are added, reassigned, or the goal changes. Status, blockers, and asks are derived live from the board and roster—never stored in `plan.json`.

```json
{
  "goal": {
    "title": "Fix Hub split pane layouts",
    "line": "Audit, fix, then verify in both themes."
  },
  "tasks": {
    "auditor": "Audit split panes across states",
    "fixer": "Put split panes in one card"
  },
  "threads": [
    {
      "id": "t-split",
      "title": "Split pane cards",
      "goal": "Panes share one card with clean headers.",
      "tasks": ["auditor", "fixer"]
    }
  ]
}
```

- `goal.title`: 4–8 words. `goal.line`: ≤ 12 words.
- `tasks`: map of `<member_name>` -> concise task description.
- `threads`: 1–6 outcome-oriented groups; each thread has `id` (`^[a-z0-9-]{1,40}$`), `title`, `goal`, `tasks: string[]`. Thread state (`blocked` > `active` > `queued` > `done`) is derived from its member statuses and latest board posts.

### 6.2 Screenshot Timeline (`Screenshot: <path> | <caption>`)

Workers performing visual/UI work flag screenshots on their own line in a board post:

```text
Screenshot: /abs/path/to/shot.png | Header alignment fixed in dark mode
```

- **Regex** (case-insensitive, multiline; extended from Antigravity's `SHOT_RE` to support both POSIX and Windows absolute paths):
  ```js
  const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?((?:\/|[A-Za-z]:[\\/])[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;
  ```
- **Extraction Rules**:
  - Only posts by task workers count (ignore `coordinator`, `narrator`, `monitor` so briefs quoting the format are never mistaken for frames).
  - Deduplicated by `path` (re-posting the same path moves it to the latest `seq`).
  - Retains the newest `MAX_POSTED_FRAMES = 24` frames.
  - `caption` is trimmed and capped at `80` characters.
- **Serving (`GET /api/frame`)**:
  - Only serves paths listed in the active swarm's extracted `frames` (or `view.json`'s `reel.frames`).
  - Canonicalizes with `realpath`, rejects `..` / `%` / NUL, enforces containment within `<dataDir>/artifacts/` (or `<appData>/brain/`), checks extension ∈ `{.png, .jpg, .jpeg, .webp}` and size ≤ `8 MiB`.

### 6.3 Optional Narrator `view.json` Schema (Compat)

If a `view.json` exists (≤ 64 KB), the UI validates and sanitizes it:
- Top-level: `version: 1`, `as_of_seq`, `updated_at`, `headline`, `goal: {title, line}`, `running_summary`, `phase: {label, index, total}`, `threads: [...]`, `workstreams: [...]`, `attention: [...]`, `milestones: [...]`, `risks: [...]`, `now: Record<string, string>`, `reel?: {frames: [{path, seq, caption}]}`, `feedback_ack?: {through_seq, text}`.
- Closed enums:
  - `workstream.state`: `queued | active | blocked | review | done | failed`
  - `attention.kind`: `decision | failure | review | stuck | quota | error | fyi`
  - `attention.severity`: `high | med | low`
  - `action.type`: `open_conv | board_post | url | file`
- Custom `view.html` (≤ 48 KB) renders inside `<iframe sandbox="allow-scripts">` with strict CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'`).

### 6.4 HTTP REST & Live Streaming API

Base server binds to `127.0.0.1:<port>` (default `7777`).

#### Read / Observe Endpoints (Antigravity Sidecar Parity)
- **`GET /api/swarms`**
  Lists all local swarms (`[{ swarm_id, title, head, member_count, active_count, updated_at }]`).
- **`GET /api/swarm?swarm=<id>[&member=<name>][&etag=<E>][&omitRaw=1][&tail=N][&since=H&known=K&rosterKey=R]`**
  Returns the full (or delta / tailed / `unchanged: true`) snapshot:
  - `id`, `title`, `etag`, `head`, `rosterKey`
  - `members`: sorted (coordinator first, then alphabetical), each with `name`, `role`, `model`, `status`, `wake_mode`, `wait_since`, `last_read_seq`, `unread`, `posts`, `lastPostSeq`, `lastPostTime`, `steps`, `activity`, `killed`, `workspace_mode`, `workspace`, `channels`, `failure`, `quota_paused`
  - `messages`: `[{ seq, agent, text, time, ts, channel, control, mentions, via_channel, all }]`
  - `channels`: `[{ name, topic, created_by, archived }]` (when topic channels exist)
  - `edges`: `[{ from, to, count, direct, viaAll }]`
  - `plan`: parsed `plan.json` (if present)
  - `frames`: extracted screenshot timeline `[{ path, seq, caption }]`
  - `view`: narrator `view.json` / `view.html` metadata (if present)
  - `systemAttention`: derived stuck (>10 min without transcript progress while working) / error (>60 s settled tool failure or model error) / quota items
- **`GET /api/swarm/messages?swarm=<id>&before=<B>&beforeSeq=<S>&rosterKey=<R>[&limit=200][&fromSeq=Q]`**
  Lazy-loads earlier message pages when opened with `tail=N`.
- **`GET /api/swarm/raw?swarm=<id>`**
  Returns raw text of `members.json`, `board.jsonl`, `plan.json`, and `view.json`.
- **`GET /api/frame?swarm=<id>&path=<absPath>`**
  Serves validated screenshot image bytes (`Cache-Control: private, max-age=3600`).

#### Real-Time Stream Endpoints (SSE & WebSocket)
- **`GET /api/swarm/events?swarm=<id>[&since=<seq>]`** (Server-Sent Events, `text/event-stream`)
- **`WS /ws/swarm?swarm=<id>[&since=<seq>]`** (WebSocket)

Both emit JSON frames with the same envelope:
```ts
export type SwarmStreamEvent =
  | { type: "snapshot"; swarm_id: string; head: number; data: SwarmSnapshot }
  | { type: "message"; swarm_id: string; seq: number; message: ProcessedMessage }
  | { type: "member_update"; swarm_id: string; member: MemberSnapshot }
  | { type: "channel_update"; swarm_id: string; channels: ChannelMeta[] }
  | { type: "plan_update"; swarm_id: string; plan: PlanJson | null }
  | { type: "title_update"; swarm_id: string; title: string }
  | { type: "heartbeat"; ts: number };
```
If `since` is supplied, the server replays any messages with `seq > since` before streaming live events; clients fall back to `GET /api/swarm` on gap or `rosterKey` mismatch.

#### Control Endpoints (Standalone Dashboard & CLI)
- `POST /api/swarms` — create a new swarm (`{ title, workspace, coordinator_model }`).
- `POST /api/swarm/post` — post a message as coordinator/user (`{ swarm_id, agent, text, channel }`).
- `POST /api/swarm/feedback` — relay UI feedback (`@narrator user feedback: ...` or coordinator prompt).
- `POST /api/swarm/members` — add worker(s) (`swarm{action:"add"}` wrapper).
- `POST /api/swarm/members/:name/kill` — kill a worker.
- `POST /api/swarm/members/:name/model` — switch a worker's model.
- `GET /api/swarm/conversations/:name` — inspect a member's conversation transcript (`conversations/<id>.jsonl`).

### 6.5 Swarm UI Views

1. **Overview**: Goal header (`plan.json`), thread cards (ordered `blocked` -> `active` -> `queued` -> `done`), system attention strip (errors/quota/stuck), and interactive Screenshot Timeline reel (frame scrubber + caption + `#seq` jump link).
2. **Board**: Monochrome chat feed with channel tabs (`#main`, `#<topic>`, `*`), sender grouping (within 10 min), recipient pills (`→ @a @b`), clickable `#<seq>` citation pills, `@mention` highlighting, "New" unread divider, pinned search + poster/recipient filter panel, "Follow" auto-scroll + "Latest" jump button, and "Show earlier posts" pagination.
3. **Members**: Sorted list (active -> waiting -> stopped -> killed; killed hidden by default behind "Show killed (N)"), status dot (green = working, hollow = waiting, amber = quota/error, grey = killed), model badge, workspace mode/path, channel chips, step/post/unread counts, live activity shimmer, and click-to-inspect transcript drawer.
4. **Graph**: Interactive `@mention` directed graph (node status dots, weighted edges, `@all` badge vs dashed expansion toggle, "Hide inactive" toggle, and timeline replay scrubber with play/pause/speed).
5. **Raw**: Syntax-highlighted read-only inspector for `members.json`, `board.jsonl`, and `plan.json` with one-click copy.

---

## 7. Standalone Agent Integration

### 7.1 MCP Server (`agswarm mcp`)

Exposes `swarm`, `post_message`, `read_board`, and `swarm_wait` over:
- **stdio** (`agswarm mcp --swarm <id> --agent <name> --data-dir <dir>`): lets any external MCP-capable agent (Claude Code, Codex, Cursor, Antigravity, Gemini CLI) join a swarm as coordinator or worker.
- **Streamable HTTP** (`POST /mcp` with `X-Swarm-Id` and `X-Swarm-Agent` headers): allows multiple remote/local agents to share one running Swarm Engine process.

### 7.2 CLI (`agswarm`)

| Command | Description |
|---|---|
| `agswarm serve [--port 7777] [--data-dir ~/.antigravity-swarm]` | Start the Swarm Engine + Web UI + HTTP MCP server |
| `agswarm create --title "..." [--workspace .]` | Create a swarm and print `swarm_id` + `open_board` URL |
| `agswarm status <swarm_id> [--json]` | Print roster, states, channels, and unread counts |
| `agswarm post <swarm_id> --as <agent> [--channel main] "<text>"` | Post a message to the board |
| `agswarm read <swarm_id> [--since 0] [--channel *]` | Read board messages |
| `agswarm watch <swarm_id>` | Tail live board stream in terminal via SSE |
| `agswarm run <swarm_id> --prompt "<task>" [--model ...]` | Launch a full autonomous swarm with the built-in LLM runner |

### 7.3 Pluggable LLM Worker Runner

Built-in worker execution loop for standalone autonomous swarms:

```ts
export interface ModelProvider {
  id: string;
  listModels(): Promise<ModelInfo[]>;
  streamTurn(req: TurnRequest, signal: AbortSignal): AsyncIterable<TurnEvent>;
}
```

- **Providers**:
  - `openai` (OpenAI / OpenAI-compatible base URLs, `OPENAI_API_KEY` / `OPENAI_BASE_URL`)
  - `anthropic` (`ANTHROPIC_API_KEY`)
  - `gemini` (`GEMINI_API_KEY`)
  - `mock` (deterministic scripted provider for zero-API-key end-to-end integration tests)
- **Worker Runtime Loop**:
  1. On wakeup, marks member `working`, loads `conversations/<id>.jsonl`, and injects `<swarm_worker>` system prompt (roster name, channels, ownership rules, board-head lag nudge if unread posts exist).
  2. Runs model + tool loop (`swarm`, `post_message`, `read_board`, `swarm_wait`, plus workspace file/shell tools scoped to `member.workspace`).
  3. Persists every step to `conversations/<id>.jsonl` so the UI shows live step count & activity and `fork` / restart recovery work seamlessly.
  4. On `swarm_wait` (when no concerning message exists) or turn end without tool calls, runs `park_guard`, updates `state = "waiting"`, and yields cleanly.
  5. On HTTP 429 / quota error, invokes `quota_pause`, notifies owner, and parks without crashing.
