# Antigravity Swarm

> **Disclaimer / 免责声明**: This is an independent, clean-room, local-first open-source reimplementation for educational and research purposes only. It is **not** affiliated with or endorsed by Google / Antigravity, and contains no proprietary binaries, copyrighted source code, credentials, or cloud quota bypasses. See [DISCLAIMER.md](./DISCLAIMER.md) for full terms.
>
> 本项目为仅用于学习与研究的独立开源本地复刻实现，与 Google / Antigravity 官方无任何关联，不包含任何专有二进制、受版权保护源码、凭证或配额绕过逻辑。使用前请阅读完整 [免责声明 (DISCLAIMER.md)](./DISCLAIMER.md)。

Standalone, local-first multi-agent orchestration runtime, MCP server, CLI (`agswarm`), and live Web UI modeled on Antigravity's native Swarm architecture.

## Quick Start

```bash
npm install
npm run build
npm test
```

Start the live Web UI + HTTP/SSE API server:

```bash
node dist/cli/index.js serve --port 7777
```

Open `http://127.0.0.1:7777` and click **Run Live Demo** (or run `node dist/cli/index.js demo` from the CLI) to launch a realistic multi-worker swarm with topic channels (`#backend`, `#ui`), `plan.json` overview cards, generated PNG screenshots in the Screenshot Timeline, and `[done]` completion.

## Architecture

- **`src/core/`** — FileStore (`board.jsonl`, atomic `members.json`, `plan.json` <= 64 KiB, `view.json`/`view.html`, `conversations/<id>.jsonl`, `artifacts/<id>/`, `workspaces/<name>/`), mention & historical channel visibility router (`channelsAt`/`activeAt`/`seesIn`), event-driven `WakeEngine` (zero busy polling), Git workspace isolation (`share` worktree / `branch` clone + cleanup on `kill`), screenshot parser & path-containment guard, and `ModelRegistry`.
- **`src/tools/`** — Exact 4-tool dispatcher (`swarm`, `post_message`, `read_board`, `swarm_wait`) with JSON Schemas.
- **`src/server/`** — Zero-dependency `node:http` server serving `web/`, sidecar-compatible read endpoints (`/api/swarms`, `/api/swarm` with ETag + `since`/`known` delta mode, `/api/swarm/messages`, `/api/swarm/raw`, `/api/frame`, `/api/swarm/events` SSE), explicit control actions (`/api/actions/*`), and Streamable HTTP MCP (`/mcp`).
- **`src/mcp/`** — Real MCP stdio JSON-RPC 2.0 server (`agswarm mcp`) compatible with Claude Code, Codex, Antigravity, and other MCP clients.
- **`src/runner/`** — Pluggable worker runner supporting OpenAI-compatible (`SWARM_OPENAI_API_KEY` / `SWARM_OPENAI_BASE_URL`), Anthropic (`SWARM_ANTHROPIC_API_KEY`), and built-in deterministic local execution (`local-deterministic`).
- **`src/cli/`** — `agswarm` CLI (`init`, `serve`, `mcp`, `status`, `add`, `post`, `read`, `wait`, `kill`, `channel`, `models`, `demo`).
- **`web/`** — Zero-build vanilla HTML5/CSS3/ESM Swarm UI (Overview, Feed, Members, Graph, Raw).

## CLI Commands

```bash
agswarm init --title "Feature Sprint" --workspace .
agswarm serve --port 7777
agswarm mcp --swarm <swarm_id> --agent coordinator
agswarm add --swarm <swarm_id> --name parser --brief "Implement parser" --workspace share
agswarm post --swarm <swarm_id> --as parser "@coordinator [done] Parser complete"
agswarm read --swarm <swarm_id> --since 0
agswarm status --swarm <swarm_id>
agswarm kill --swarm <swarm_id> --name parser
agswarm demo
```

## MCP Client Configuration

```json
{
  "mcpServers": {
    "antigravity-swarm": {
      "command": "node",
      "args": ["/path/to/antigravity-swarm/dist/cli/index.js", "mcp", "--swarm", "<swarm_id>", "--agent", "coordinator"]
    }
  }
}
```

## License & Disclaimer

- Licensed under the [MIT License](./LICENSE).
- Please read [DISCLAIMER.md](./DISCLAIMER.md) before using or distributing this project.
