# REA Static Analysis Evidence: Antigravity Packaged Electron App & Swarm Board Sidecar

> **Scope & Provenance**: Read-only static analysis performed with `rea` CLI v6.7.0 against Antigravity v2.42.0 (`<LOCALAPPDATA>\Programs\Antigravity\resources\app.asar`) and its unpacked built-in Swarm Board sidecar (`<USER_HOME>\.gemini\antigravity\builtin\plugins\swarm\sidecars\swarm_board`). Temporary REA JSON outputs are kept out of version control (`.rea-cache/`). No files inside the target installation directory were modified.

---

## Executive Summary & Architectural Boundary

1. **`app.asar` contains ZERO Swarm UI views, Swarm state machines, or Swarm tool schemas.**
   Across all 216 non-`node_modules` JavaScript files in `app.asar`, there are no references to `swarm`, `open_board`, `read_board`, `post_message`, `swarm_wait`, or `plan.json` (the single `coordinator` string in `dist/desktopHost/rtcTransport.js` is unrelated WebRTC signaling).
2. **How `app.asar` hosts the Swarm UI**:
   - `app.asar` is strictly the Electron desktop host shell. `dist/languageServer.js` spawns `resources/bin/language_server.exe` (251.69 MB Go binary), and `dist/main.js#resolveLocalHubEntryUrl` loads the Hub renderer directly from `http://127.0.0.1:<lsPort>/`.
   - `language_server.exe` embeds the built-in Swarm plugin (`assets/shared/plugins/swarm/sidecars/swarm_board/`) and unpacks it to `~/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/`.
   - `app.asar` bridges that Node.js sidecar into the Hub renderer via a privileged custom protocol `plugin://<authority>` (`dist/customScheme.js`, `dist/ipcHandlers.js`, `dist/preload.js`, `dist/redirects.js`), mapping each authority to `http://localhost:<sidecarPort>`.
3. **Complete Swarm UI & Client Protocol**:
   All Swarm Board UI architecture, `plan.json` rendering, screenshot timeline parsing, channel tabs, member status badges, Narrator sandboxed frame protocol, and client polling/cursor state machine live inside the `swarm_board` sidecar (`main.mjs`, `board_cache.mjs`, `channels.mjs`, `app.js`, `hive.js`, `narrator_bootstrap.js`, `index.html`, `sidecar.json`).

---

## REA Command Outputs & Evidence Ledger

| Artifact / Target | REA Command | Evidence ID | Subject SHA-256 | Cached JSON | Key Counts |
|---|---|---|---|---|---|
| `app.asar` (inventory) | `rea inspect-artifact "...\resources\app.asar" --format json --full-output --integrity-policy record-and-continue` | `ev_f950d4f786e35459c6992fe2ed5adefb3eaa64a2f74145a9de24019ffdaa1ba3` | `bbf8e02cfd449ce29ea0f3276dfc536150321ea5c385bf1d95a436a464961d05` | `.rea-cache/app-asar-inspect.json` | 1,334 nodes, 1,351 occurrences, 1,203 files (216 non-`node_modules`), 0 integrity contradictions |
| `app.asar` (extract) | `rea extract-artifact "...\resources\app.asar" --format json --integrity-policy record-and-continue` | `ev_8b23873257ca37df83ce3ae6f96a66502e18f6977bda8a2c683a81c9abc15517` | `bbf8e02cfd449ce29ea0f3276dfc536150321ea5c385bf1d95a436a464961d05` | `.rea-cache/app-asar-extract.json` | Containment verified; extracted all regular files |
| `app.asar` (core JS graph) | `rea analyze-javascript-application "...\resources\app.asar" --source-path dist/main.js --source-path dist/preload.js --source-path dist/ipcHandlers.js --source-path dist/languageServer.js --source-path dist/customScheme.js --format json --integrity-policy record-and-continue` | `ev_83604ac05e9f6b68d2129fe55a1560eb282979cbb8c0ef69f4626ec72fa56449` | `bbf8e02cfd449ce29ea0f3276dfc536150321ea5c385bf1d95a436a464961d05` | `.rea-cache/app-asar-js-core.json` | 17 `contextBridge` APIs, 258 IPC ops, 175 literal channels, 68 main handlers, 65 paired renderer transmissions, 9 sender validations |
| `swarm_board` sidecar | `rea analyze-javascript-application "...\builtin\plugins\swarm\sidecars\swarm_board" --artifact-format directory --format json` | `ev_93d7c4210b1bf5c77b638fe2d1192d634cd75e3cf749f2dc09d3f0f1d9133811` | `a00501cf4cfd135aa173c04ec33a08d91c8c975c5e07c28ef675cbe610882413` | `.rea-cache/swarm-board-js-analysis.json` | 10 source/metadata artifacts analyzed (`app.js`, `board_cache.mjs`, `channels.mjs`, `gif.js`, `hive.js`, `index.html`, `main.mjs`, `narrator_bootstrap.js`, `package.json`, `sidecar.json`) |

### `app.asar` Electron-to-Sidecar Bridge Symbols

| File inside `app.asar` | Key Symbols | Role in Swarm Hosting |
|---|---|---|
| `dist/main.js` | `resolveLocalHubEntryUrl`, `handleDeepLink`, `PROTOCOL` | Loads Hub renderer from `${WINDOW_ORIGIN}:${getLsPort()}/`; forwards `deep-link` IPC events to Hub `webContents`. |
| `dist/languageServer.js` | `LS_BINARY`, `startLanguageServer`, `getLsPort`, `getLsCsrfToken`, `mintLanguageServerBootstrapToken` | Spawns `resources/bin/language_server.exe` which owns Swarm orchestration and sidecar lifecycle. |
| `dist/customScheme.js` | `extensionAuthorities` (`Map`), `registerCustomSchemes`, `registerCustomSchemeHandlers` | Registers privileged `plugin://` scheme (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`, `allowServiceWorkers`, `codeCache`) and proxies `plugin://<authority><pathname><search>` to `http://localhost:<port>`. |
| `dist/redirects.js` | `fetchWithoutFollowing`, `pluginResponse` | Keeps `plugin://` redirects strictly within the sidecar's own origin. |
| `dist/ipcHandlers.js` | `ipcMain.handle('extensions:send-authorities', ...)` | Updates `extensionAuthorities` for local Hub windows; triggers `remoteSidecars.js` refresh for SSH windows. |
| `dist/preload.js` | `contextBridge.exposeInMainWorld('extensions', extensionsAPI)`, `electronNative.openExternal`, `deep-link` | Exposes sidecar authority registration and external-link/deep-link bridges to the Hub renderer. |

---

## 1. Swarm UI Architecture (`builtin/plugins/swarm/sidecars/swarm_board/`)

### 1.1 Sidecar Registration & Feature Flags (`sidecar.json`)
- **Command**: `node main.mjs`, `restart_policy: "always"`, `has_web_ui: true`, `agent_permissions.allows_user_interactions: false`.
- **Entrypoint**: `ui_config.views[0] = { path: "/", entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE", title: "Swarm" }`.
- **Env Flags** (injected by `language_server.exe`):
  - `SWARM_OVERVIEW` ← `${flag:enable-swarm-overview}` (enables Built-in Overview driven by `plan.json` + board screenshots).
  - `SWARM_GRAPH_TAB` ← `${flag:enable-swarm-graph-tab}` (on by default).
  - `SWARM_RAW_TAB` ← `${flag:enable-swarm-raw-tab}` (off by default).

### 1.2 Top-Level Views & DOM Contract (`index.html`, `app.js`, `hive.js`)
- **States**: `state.view ∈ { 'loading', 'board', 'empty' }` (`data-testid`: `swarm-loading`, `swarm-board`, `swarm-empty-state`).
- **Header**: `swarm-title`, `swarm-live` (Live indicator), `swarm-meta` (active/waiting/killed counts, last post time, current member identity), `swarm-source` (remote board indicator).
- **Tabs** (`swarm-tabs`, keyboard Arrow/Home/End):
  1. **Overview** (`swarm-tab-overview`, badge `swarm-tab-badge-overview` = `systemAttention.length + attention.length`): shown when `SWARM_OVERVIEW=true` OR `view.json`/`view.html` exists; default tab when enabled.
  2. **Board / Feed** (`swarm-tab-feed`, count `swarm-tab-count-feed`): chat feed with `#<seq>` clickable pills, `@mention` highlights, 10-minute same-sender grouping, "New" unread divider (`swarm-unread-divider`), search (`swarm-search`), collapsible filter panel (`swarm-filters`: poster, recipient, Follow switch, per-member chips), 200-post sliding window (`FEED_PAGE_SIZE = 200`) with `swarm-load-earlier` and `swarm-jump-latest`.
  3. **Members** (`swarm-tab-members`, count `swarm-tab-count-members`): rendered via `window.SwarmHive.update(snapshot, el, { view: 'cards' })` (pixel bees on 22×18 `<canvas>`), ordered active → waiting → killed (coordinator first, then alphabetical); killed members hidden by default behind `swarm-members-show-killed`.
  4. **Graph** (`swarm-tab-graph`): mention graph + honeycomb Hive map (`hive.js#hiveStates`) with replay bar (`?tab=graph&replay=N`), "Hide inactive", "Expand `@all`", and client-side GIF89a export (`gif.js`, `swarm-graph-export-gif`).
  5. **Raw** (`swarm-tab-raw`): lazy-loaded `members.json`, `board.jsonl`, `view.json` via `/api/swarm/raw` with copy button (`swarm-raw-copy`).

### 1.3 Overview Pane: Built-in (`plan.json`) vs Narrator (`view.json` + `view.html`)
1. **Built-in Overview (`hive.js#toModel`, `hive.js#threadsView`)** — active when `SWARM_OVERVIEW=true` and no `view.json` is present:
   - **File path**: `<appData>/brain/<coordinatorConv>/.system_generated/swarm/plan.json` (read in `main.mjs` with `VIEW_MAX_BYTES = 65536` / 64 KiB cap).
   - **Schema**:
     ```json
     {
       "goal": { "title": "string (<=80 chars)", "line": "string (<=120 chars)" },
       "tasks": { "<workerName>": "string (<=120 chars)" },
       "threads": [
         {
           "id": "string (default 't'+i, <=48 chars)",
           "title": "string (required, <=40 chars)",
           "goal": "string (optional, <=100 chars)",
           "tasks": ["<workerName>", "..."]
         }
       ]
     }
     ```
   - **Mapping (`hive.js` L916–922, L1044–1052, L1103–1108)**:
     - `plan.threads[].tasks` (array of worker names) is mapped to `workstreams` (coordinator's name normalized to `'coordinator'`). Up to 12 threads rendered in Overview (`threads`), up to 400 in Hive map (`hiveThreads`).
     - `plan.tasks[memberName]` supplies each worker's task title; falls back to extracting a 16-word summary from the worker's initial `@brief` post (`briefOf`).
     - Live workstream state (`fallbackState`) is derived from roster + transcript + latest post:
       - `killed` → `(trouble || !lastPost) ? 'stopped' : 'done'`
       - `trouble || waiting_on` → `'blocked'`
       - `working || needs_you` → `'active'`
       - `parked` with post → `(closed || [done] post) ? 'done' : 'review'`
       - `parked` without post → `'queued'`
     - Swarm is considered `closed` (`finished`) when no non-killed team member is `working`, no live `systemAttention` exists, and the latest team post is from `coordinator` starting with `[done]`.
2. **Narrator Overview (`view.json` + `view.html`)**:
   - Read from swarm dir, falling back to `<appData>/brain/<narratorConv>/swarm_view/` (each capped at 64 KiB; last good JSON parse retained on transient write errors).
   - **`view.json` closed-enum schema** (re-validated in `app.js#sanitizeView`):
     `{ version, as_of_seq, updated_at, headline, phase: { label, index, total }, attention: [{ id, kind ∈ decision|failure|review|stuck|quota|error|fyi, severity ∈ high|med|low, title, why, refs, actions }], workstreams: [{ id, title, owners, state ∈ queued|active|blocked|review|done|failed, note, refs, actions, progress? }], milestones: [{ id, text, refs }], risks: [{ id, text, refs }], feedback_ack: { through_seq, text }, reel?: { frames: [{ path, seq, caption }] }, now?: { [member]: string } }`.
   - **Sandboxed Frame (`NarratorFrameHost` in `app.js` L3168–3410)**:
     - `<iframe sandbox="allow-scripts">` with `srcdoc`, CSP `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'`.
     - Parent → Frame `postMessage`: `DATA_UPDATE { view, meta }`, `THEME { tokens, scheme }`.
     - Frame → Parent `postMessage` (max 8 KiB, verified `event.source`, 3 s watchdogs): `READY`, `RENDERED { as_of_seq, height (120..20000) }`, `ERROR { message }`, `NAVIGATE { action: { type, target } }`, `FEEDBACK_INTENT { target_id }`.

### 1.4 Screenshot Timeline Parsing & Serving (`main.mjs` L1674–1734, `hive.js` L1099–1102)
- **Regex (`main.mjs#SHOT_RE`)**:
  ```js
  const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?(\/[^\s`|]+\.(?:png|jpe?g|webp))`?\s*(?:\|\s*(.+?))?\s*$/gim;
  ```
  *(Comment notes parity with Go `core/native_swarm/kill_cleanup.go:swarm_screenshot_re`.)*
- **Extraction Rules (`appendPostedFrames` / `postedFrames`)**:
  - Scans worker posts only (explicitly skips `coordinator` and role workers `narrator` / `monitor` so coordinator briefs quoting the format are ignored).
  - Deduplicates by absolute path (re-posting a path moves it to the latest position in the map).
  - Caption truncated to 80 chars (`main.mjs`), 90 chars (`hive.js`); max `MAX_POSTED_FRAMES = 24` from board posts (or up to 40 from `view.json` `reel.frames`).
  - Timeline reel only renders when `out.length >= 2`.
- **Image Serving (`GET /api/frame?conversationId=<id>&path=<absPath>`)**:
  - Path must appear in `view.json` `reel.frames` OR (when `BUILTIN_OVERVIEW` is true and `reel.frames` is empty) in `postedFrames`.
  - Extension allowlist: `.png` (`image/png`), `.jpg`/`.jpeg` (`image/jpeg`), `.webp` (`image/webp`).
  - `canonicalFile(target, brainPrefix(appData))` enforces `realpath` containment under `<appData>/brain/` and `size <= MAX_FRAME_BYTES` (8 MiB). Returns `Cache-Control: private, max-age=3600` or `404`.

### 1.5 Member Status Badges & Derivation
- **Backend (`main.mjs#statusOf`, L829–834)**:
  - Returns `'killed'` if `m.killed`.
  - Else if transcript summary yields boolean `tr.idle`: `tr.idle ? 'waiting' : 'working'`.
    - A turn is `idle` when it ended on a reply with no tool calls, or on a tool batch containing `swarm_wait` with `status === 'DONE'`.
    - **Background-command override**: if a non-daemon `run_command` is still `RUNNING` (not cleared by a system end notice in transcript or `.system_generated/messages/undelivered/`, `manage_task` `kill`, or `TASKS_STOPPED_RE`), the member stays `'working'`.
  - Fallback (no transcript): `m.wake_mode === 'mentions' || m.wake_mode === 'anything'` → `'waiting'`, else `'working'`.
- **UI Labels**:
  - `app.js#STATUS_LABEL`: `{ working: 'Active', waiting: 'Waiting', killed: 'Killed' }`.
  - **Note on `stopped`**: In `swarm_board`, `stopped` is used for (a) narrator status badge when all narrators are killed (`narratorState === 'killed'` → badge `stopped`; `paused` → `paused: quota/error`), and (b) built-in Overview workstream state when a worker was killed with a failure or before posting (`fallbackState` → `'stopped'`). Runtime `stopped` (unloaded process after restart) is a Go `swarm status` state not separately distinguished from `waiting` in `main.mjs#statusOf`.
  - `hive.js` Overview member states: `needs_you` (priority 0) | `working` (1) | `waiting_on` (2) | `parked` (3); Graph `hiveStates`: `working | wait | needs | issue | done | idle | retired | unborn`.
  - `systemAttention` (from transcripts only): model `ERROR_MESSAGE` (immediate) or failed tool step settled ≥ 60 s (`STEP_ERROR_SETTLE_MS`) → `error` or `quota` (`RESOURCE_EXHAUSTED`, `429`, `quota`); `working` without background command and no transcript update for > 10 min (`STUCK_MS`) → `stuck`.

### 1.6 Channel Tabs & Visibility (`channels.mjs`, `app.js` L1010–1060)
- **Channel Rules (`channels.mjs`, mirrors Go `board/mentions.go` & `board/channel_mentions.go`)**:
  - Default channel: `MAIN = 'main'` (`""` or absent); wildcard: `ALL = '*'`.
  - Channel name regex: `CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/`; reserved names: `main`, `all`, `here`.
  - Role defaults (`effectiveChannels`): `coordinator`, `narrator`, `monitor` (or roleless/worker matching `/^(?:narrator|monitor)(?:-\d+)?$/`) default to `['*']`; ordinary workers default to `[]` (`main` only).
  - Control messages (`msg.control = { op, channel, topic, members, prev, next }`, `op ∈ create | archive | subscribe | unsubscribe`) rebuild channel registry (`channelRegistry`) and historical per-message membership (`channelsAt`, `activeAt`). Control messages never count as unread (`countsUnread`).
  - `@#channel` mentions (`channelMentions`, `mentionsIn`): addresses all members whose effective set at that `seq` contains `channel` or `'*'` while the channel is active (created and not yet archived); `@#main` addresses nobody.
  - Visibility (`seesIn`): a member sees `msg` iff `channel === 'main'`, `msg.agent === name`, `channel ∈ effectiveSet`, `'*' ∈ effectiveSet`, or `mentionsIn(...)` is true.
- **UI Rendering (`app.js#renderChannels`)**:
  - Hidden (`#channel-tabs` and `#f-channel-wrap`) until the swarm has ≥ 1 non-main channel.
  - Renders `All` (`data-channel=""`), `#main`, and each `#<name>` (`data-testid="swarm-channel-tab"`) with per-channel post count (`chip-count`) and `archived` CSS class, synced with `<select id="f-channel">`. Non-main posts show clickable `#<channel>` chips (`data-testid="swarm-message-channel"`).

### 1.7 User Feedback & `open_board` Link Format
- **`open_board` link format** (observed in `language_server.exe` at `0x4ee912d` and `0x5092e7e`, emitted by `swarm` `add`/`status` responses in JSON field `open_board`):
  ```markdown
  [Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)
  ```
  General sidecar pill syntax: `[Label](sidecar://<sidecar-id>/<view-path>)` (default keyboard shortcut `alt+s`). Note: `plugin://` links are internal iframe proxy URLs and are explicitly NOT valid chat links.
- **User Feedback Paths (`app.js`, `narrator_bootstrap.js`)**:
  - Overview footer (`swarm-overview-footer`): `"Want this view different? Tell the coordinator."` + **Open coordinator chat** (`swarm-overview-open-coordinator` → `window.sidecar.ui.toggleConversation(coordConvId)`) + narrator's `feedback_ack`.
  - Narrator card hover 💬 button posts `FEEDBACK_INTENT { target_id }`: parent validates `^[a-z0-9-]{1,40}$` against IDs in `view.json`, opens coordinator chat, and copies `user feedback on card <id>: ` to clipboard.
  - User-activation gate for `NAVIGATE` and `FEEDBACK_INTENT`: requires `navigator.userActivation.isActive`, `document.activeElement === iframe`, no parent input event in the last 5.5 s, 100 ms defer check, and ≥ 250 ms cooldown between gated messages.

---

## 2. Client-Side State Machine, RPC/HTTP Protocol & Board Cursor Model

### 2.1 Transport & Polling State Machine (`app.js` L14–91, L433–516)
- **No WebSocket or SSE**: The sidecar is strictly read-only (`GET`-only, zero `POST` routes) and polled via `window.sidecar.fetch` (or `fetch` standalone) with header `X-Sidecar-Background-Poll: 1`.
- **Cadence**:
  - `POLL_MS = 1500` ms (local active swarm)
  - `REMOTE_POLL_MS = 5000` ms (SSH/remote host)
  - `IDLE_POLL_MS = 3000` ms (no swarm in conversation; re-resolves so `/swarm` auto-appears)
  - `HIDDEN_POLL_MS = 60000` ms (keepalive when tab hidden on local host; paused on remote host)
  - Live indicator goes stale when `Date.now() - state.lastOk > pollMs * 4`.
- **Host Sidecar Bridge RPC (`window.sidecar`, injected by `/preload.js`)**:
  - `window.sidecar.conversationId` (overridable via `?conversationId=` standalone)
  - `window.sidecar.fetch(path, init)`
  - `window.sidecar.ui.toggleConversation(convId)`
  - `window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri })`

### 2.2 Sidecar HTTP API (`main.mjs` L1705–1808)
1. `GET /api/swarm[?conversationId=X][&etag=E][&omitRaw=1][&tail=N][&viewKey=V][&since=H&known=K&rosterKey=R]`
   - No swarm → `{ conversationId, swarm: null, member: null }`
   - Unchanged → `{ conversationId, swarm, member, unchanged: true, etag }` (32-char hex SHA-256 over `swarm|member|sourceKey|title|trKeys|viewEtag|planStat|allowedFiles|stuckKeys`)
   - Changed → Full or tailed/delta snapshot: `{ conversationId, swarm, member, id, title, appData, dir, etag, head, rosterKey, viewKey?, firstUnreadSeq?, delta?, since?, messagesOffset?, pinnedMessages?, members, messages, edges, channels?, unseen?, narrator, narratorState, view, plan?, frames?, allowedFiles, systemAttention, builtinOverview, source?, raw? }`.
2. `GET /api/swarm/messages?before=B&beforeSeq=S&rosterKey=R[&conversationId=X][&limit=L][&fromSeq=Q]`
   - Lazy backward paging for `[offset, before)` omitted by `tail=N`; returns `{ conversationId, swarm, rosterKey, offset, before, totalMessages, messages }`, or `{ stale: true }` / `{ notFound: true }` if `rosterKey` or `beforeSeq` mismatches.
3. `GET /api/swarm/raw[?conversationId=X]`
   - On-demand `{ conversationId, swarm, raw: { members, board, view } }` for the Raw tab.
4. `GET /api/frame?conversationId=X&path=P`
   - Verified image bytes (`png`/`jpeg`/`webp`, ≤ 8 MiB) under `<appData>/brain/`.

### 2.3 Board Sequence, Cursor & Delta Model (`main.mjs` L1783–1807, `board_cache.mjs`, `app.js` L450–464)
- **Storage**: `<appData>/brain/<coordinatorConv>/.system_generated/swarm/board.jsonl` (append-only NDJSON, `{ seq, agent, text, time, channel?, control? }`) and `members.json` (`{ title, members: { [name]: { conversation_id, model, role, wake_mode, wait_since, last_read_seq, last_nudged_seq, last_park_blocked_seq, killed, channels? } } }`).
- **Initial Load**: Client sends `omitRaw=1&tail=200`. If board has > 200 messages, server returns newest 200 in `messages`, sets `messagesOffset = total - 200`, includes `pinnedMessages` (omitted briefs/wakeups/last posts for Overview/Members) and `firstUnreadSeq`, plus `rosterKey` (board rewrite epoch + roster/channel digest) and `viewKey` (narrator attention-ref digest).
- **Incremental Delta Poll**: Client sends `since=<snap.head>&known=<messagesOffset + snap.messages.length>&rosterKey=<rosterKey>`.
  - Server checks `rosterKey === snap._rosterKey` AND `snap.messages[known - 1].seq === since`.
  - If prefix matches AND no newly appended message contains a `control` object, server returns `delta: true` with `messages: snap.messages.slice(known)` (and refreshes `pinnedMessages` only if `viewKey` changed).
  - Otherwise falls back cleanly to a full (or `tail=N`) snapshot.
- **Remote Multi-Machine Boards**: Anchored by `swarm.json` (`{ backend, swarm_id, db }`) + `remote_board.json` (`{ backend, label, cli, cli_env }`); `main.mjs` spawns `<cli> swarm --json --watch [--db <db>] <swarm_id>` reading NDJSON snapshots/deltas (`since: 0` = full snapshot), restarting on parse/sequence mismatch (5 s backoff) and stopping after 3 min idle.

---

## 3. Tool Names, Parameters, Validation Rules & Error Semantics

### 3.1 What Exists in `app.asar` vs `swarm_board` vs `language_server.exe`
- **In `app.asar`**: **None.** No Swarm tool declarations, parameter schemas, or error codes exist in the Electron bundle.
- **In `swarm_board` (read-only consumers of transcript/board data)**:
  - References tool names in `main.mjs` for transcript activity/idle derivation:
    - `swarm_wait` (label `'Waiting for posts'`; batch completion with `swarm_wait` `status === 'DONE'` marks member `idle` / `waiting`).
    - `manage_task` (`Action === 'kill'`, `TaskId` removes matching running background task).
    - `run_command` (`status === 'RUNNING'` keeps member `working` until end notice).
    - `manage_swarm status` (referenced in comments as `board.StateOf`).
  - **Client/Sidecar Validation Rules & Error Semantics**:
    - Member name rune class: `NAME_RUNE = /[\p{L}\p{Nd}_-]/u`; shard prefix matching: `/^(.+)-\d+$/` (`channels.mjs` L22, L43).
    - Channel name validation: `/^[a-z][a-z0-9-]{0,23}$/`; reserved: `main`, `all`, `here` (`channels.mjs` L119–120).
    - `view.json` / `view.html` / `plan.json` size limit: `VIEW_MAX_BYTES = 65536` (64 KiB); oversized or invalid JSON preserves last good parse and surfaces `jsonError` / `htmlError` in snapshot.
    - `file` action & `/api/frame` path validation: must be absolute, no `%`, NUL, `\`, or `.`/`..` segments, `realpath` must exist as regular file under `realpath(<appData>/brain/)`, image ≤ 8 MiB; invalid targets are dropped from `allowedFiles` or return HTTP `404`.
    - `url` action allowlist: `https:` only on `docs.google.com` or hosts in optional `url_hosts.json` (and subdomains).
    - `FEEDBACK_INTENT` `target_id`: `/^[a-z0-9-]{1,40}$/` and must exist in `view.json`.
    - `/api/swarm/messages` mismatch errors: `{ stale: true }` (epoch/`rosterKey` or `beforeSeq` changed), `{ notFound: true }` (`fromSeq` absent).

### 3.2 Explicit Unknowns (Outside `app.asar` Scope)
- Complete JSON Schema definitions, parameter validation error strings, and Go-side error semantics for the `swarm`, `post_message`, `read_board`, and `swarm_wait` tools reside in `resources/bin/language_server.exe` (Go runtime, analyzed by `rea-runtime` for `swarm-spec.md`), not in `app.asar`.
- The Hub renderer's own React/TypeScript handler that parses `[Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)` and opens the `SIDECAR_UI_ENTRYPOINT_AUX_PANE` iframe is served by `language_server.exe` over loopback HTTP, not packaged in `app.asar`.
