import path from "node:path";
import { SwarmEngine } from "../core/engine.js";
import { generateDemoPng } from "../core/screenshots.js";
import type { PlanJson } from "../core/types.js";

export interface DemoOptions {
  swarmId?: string;
  title?: string;
  sync?: boolean;
  stepDelayMs?: number;
}

export interface DemoResult {
  swarm_id: string;
  title: string;
  head: number;
  open_board: string;
  screenshots: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDemoScenario(
  engine: SwarmEngine,
  opts: DemoOptions = {},
): Promise<DemoResult> {
  const title = opts.title ?? "Hub Split-Pane & API Reliability Sprint";
  const roster = engine.createSwarm({
    swarmId: opts.swarmId,
    title,
    coordinatorModel: "gemini-2.5-pro",
  });
  const swarmId = roster.swarm_id;
  const delay = opts.sync ? 0 : (opts.stepDelayMs ?? 180);

  engine.dispatchSwarm(swarmId, "coordinator", {
    action: "channel",
    op: "create",
    channel: "backend",
    topic: "Core API, ETag caching, and SSE streaming",
  });
  engine.dispatchSwarm(swarmId, "coordinator", {
    action: "channel",
    op: "create",
    channel: "ui",
    topic: "Overview cards, Board feed, and Screenshot timeline",
  });

  engine.dispatchSwarm(swarmId, "coordinator", {
    action: "add",
    name: "api-engine",
    model: "claude-sonnet-4",
    channels: ["backend"],
    brief: "Implement delta polling (`since` + `known` + `rosterKey`) and SSE live push on `/api/swarm/events`.",
  });
  engine.dispatchSwarm(swarmId, "coordinator", {
    action: "add",
    name: "ui-polish",
    model: "gemini-2.5-pro",
    channels: ["ui"],
    brief: "Build the 5-tab Swarm dashboard with Overview plan cards, Board channel tabs, and Screenshot timeline.",
  });
  engine.dispatchSwarm(swarmId, "coordinator", {
    action: "add",
    name: "verifier",
    model: "gpt-4o",
    channels: ["backend", "ui"],
    brief: "Verify ETag/delta contract, screenshot path traversal guards, and cross-theme visual alignment.",
  });

  const plan: PlanJson = {
    goal: {
      title: "Ship Standalone Swarm Runtime & UI",
      line: "Implement core engine, live dashboard, and end-to-end verification.",
    },
    tasks: {
      "api-engine": "Delta polling, ETag cache & SSE event stream",
      "ui-polish": "Overview cards, Board channel tabs & Screenshot reel",
      verifier: "Contract verification, frame security & visual QA",
    },
    threads: [
      {
        id: "t-runtime",
        title: "Core Runtime & Streaming",
        goal: "Zero-polling wake engine with ETag/delta HTTP + SSE.",
        tasks: ["api-engine"],
      },
      {
        id: "t-dashboard",
        title: "Swarm Dashboard UI",
        goal: "5-tab live board with theme toggle and frame lightbox.",
        tasks: ["ui-polish"],
      },
      {
        id: "t-qa",
        title: "Verification & Security",
        goal: "Path containment, mention routing, and clean build.",
        tasks: ["verifier"],
      },
    ],
  };
  engine.setPlan(swarmId, plan);

  const updatedRoster = engine.ensureSwarm(swarmId);
  const uiArtifacts = engine.store.memberArtifactsDir(
    swarmId,
    updatedRoster.members["ui-polish"].conversation_id,
  );
  const verifierArtifacts = engine.store.memberArtifactsDir(
    swarmId,
    updatedRoster.members["verifier"].conversation_id,
  );

  const shot1 = generateDemoPng(path.join(uiArtifacts, "overview-dark.png"), {
    bg: [18, 22, 32],
    accent: [56, 189, 248],
    barRatio: 0.45,
  });
  const shot2 = generateDemoPng(path.join(uiArtifacts, "board-channels.png"), {
    bg: [22, 26, 36],
    accent: [52, 211, 153],
    barRatio: 0.78,
  });
  const shot3 = generateDemoPng(path.join(verifierArtifacts, "qa-verified.png"), {
    bg: [244, 247, 251],
    accent: [37, 99, 235],
    barRatio: 0.96,
  });

  const runSteps = async () => {
    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "api-engine", {
      channel: "backend",
      text: "@#backend Landed `GET /api/swarm` ETag + `since`/`known` delta mode and `/api/swarm/events` SSE stream. Ready for @ui-polish and @verifier to test.",
    });

    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "ui-polish", {
      channel: "ui",
      text: `@verifier Wired Overview cards and dark theme layout against \`/api/swarm\`.\nScreenshot: ${shot1} | Overview goal card and thread progress in dark mode`,
    });

    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "ui-polish", {
      channel: "ui",
      text: `@coordinator [done] Board channel tabs, mention pills, and Graph SVG view are live.\nScreenshot: ${shot2} | Board feed with #backend and #ui channel tabs`,
    });
    await engine.dispatchSwarmWait(swarmId, "ui-polish", { since: 10, mentions_only: true });

    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "api-engine", {
      channel: "main",
      text: "@coordinator [done] Core engine, Git worktree/clone isolation, and MCP stdio server passed all checks.",
    });
    await engine.dispatchSwarmWait(swarmId, "api-engine", { since: 11, mentions_only: true });

    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "verifier", {
      channel: "main",
      text: `@coordinator [done] Verified #8 and #9: ETag 304-equivalent unchanged, delta slices, path traversal blocked on \`/api/frame\`, and light-mode contrast looks crisp.\nScreenshot: ${shot3} | Final light-theme QA pass across all 5 tabs`,
    });
    await engine.dispatchSwarmWait(swarmId, "verifier", { since: 12, mentions_only: true });

    if (delay) await sleep(delay);
    engine.dispatchPostMessage(swarmId, "coordinator", {
      channel: "main",
      text: "[done] All threads verified and shipped. Swarm complete.",
    });
  };

  if (opts.sync) {
    await runSteps();
  } else {
    void runSteps();
  }

  const msgs = engine.store.readBoard(swarmId);
  const head = msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;

  return {
    swarm_id: swarmId,
    title,
    head,
    open_board: engine.openBoardUrl(swarmId),
    screenshots: [shot1, shot2, shot3],
  };
}
