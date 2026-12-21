import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SwarmEngine } from "../src/core/engine.js";
import { SwarmHttpServer } from "../src/server/http-server.js";

describe("HTTP + SSE Server (ETag, delta, frame security, control actions)", () => {
  it("serves snapshots, ETag unchanged, delta mode, frame security, and live SSE events", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-http-"));
    const webDir = path.resolve("web");
    const engine = new SwarmEngine({ dataDir });
    const server = new SwarmHttpServer({ engine, webDir, host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      const demoResp = await fetch(`${url}/api/actions/demo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sync: true }),
      });
      assert.equal(demoResp.status, 200);
      const demo = (await demoResp.json()) as {
        ok: boolean;
        swarm_id: string;
        head: number;
        screenshots: string[];
      };
      assert.equal(demo.ok, true);
      assert.equal(demo.screenshots.length, 3);
      const sid = demo.swarm_id;

      const listResp = await fetch(`${url}/api/swarms`);
      const listData = (await listResp.json()) as { swarms: Array<{ swarm_id: string }> };
      assert.ok(listData.swarms.some((s) => s.swarm_id === sid));

      const modelsResp = await fetch(`${url}/api/models?all=1`);
      const modelsData = (await modelsResp.json()) as { models: Array<{ id: string }> };
      assert.ok(modelsData.models.length >= 4);

      const snapResp = await fetch(`${url}/api/swarm?swarm=${encodeURIComponent(sid)}&omitRaw=1`);
      const snap = (await snapResp.json()) as {
        id: string;
        etag: string;
        head: number;
        rosterKey: string;
        messages: Array<{ seq: number }>;
        frames: Array<{ path: string; caption: string }>;
        plan: { goal: { title: string } };
      };
      assert.equal(snap.id, sid);
      assert.equal(snap.frames.length, 3);
      assert.ok(snap.plan?.goal?.title);

      const unchangedResp = await fetch(
        `${url}/api/swarm?swarm=${encodeURIComponent(sid)}&etag=${encodeURIComponent(snap.etag)}`,
      );
      const unchanged = (await unchangedResp.json()) as { unchanged: boolean; etag: string };
      assert.equal(unchanged.unchanged, true);
      assert.equal(unchanged.etag, snap.etag);

      const postResp = await fetch(`${url}/api/actions/post`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ swarm_id: sid, agent: "coordinator", text: "Delta follow-up" }),
      });
      assert.equal(postResp.status, 200);

      const deltaResp = await fetch(
        `${url}/api/swarm?swarm=${encodeURIComponent(sid)}&omitRaw=1&since=${snap.head}&known=${snap.messages.length}&rosterKey=${encodeURIComponent(snap.rosterKey)}`,
      );
      const delta = (await deltaResp.json()) as { delta: boolean; messages: Array<{ text: string }> };
      assert.equal(delta.delta, true);
      assert.equal(delta.messages.length, 1);
      assert.equal(delta.messages[0].text, "Delta follow-up");

      const rawResp = await fetch(`${url}/api/swarm/raw?swarm=${encodeURIComponent(sid)}`);
      const rawData = (await rawResp.json()) as { raw: { board: string; members: string; plan: string } };
      assert.ok(rawData.raw.board.includes("Delta follow-up"));
      assert.ok(rawData.raw.members.includes("api-engine"));
      assert.ok(rawData.raw.plan.includes("Ship Standalone Swarm Runtime"));

      const frameOk = await fetch(
        `${url}/api/frame?swarm=${encodeURIComponent(sid)}&path=${encodeURIComponent(snap.frames[0].path)}`,
      );
      assert.equal(frameOk.status, 200);
      assert.equal(frameOk.headers.get("content-type"), "image/png");
      const pngBytes = Buffer.from(await frameOk.arrayBuffer());
      assert.equal(pngBytes[0], 137);
      assert.equal(pngBytes[1], 80);

      const traversalResp = await fetch(
        `${url}/api/frame?swarm=${encodeURIComponent(sid)}&path=${encodeURIComponent(path.join(dataDir, "..", "secret.png"))}`,
      );
      assert.equal(traversalResp.status, 404);

      const controller = new AbortController();
      const sseResp = await fetch(
        `${url}/api/swarm/events?swarm=${encodeURIComponent(sid)}&since=${delta.messages[0] ? snap.head + 1 : snap.head}`,
        { signal: controller.signal },
      );
      assert.equal(sseResp.status, 200);
      const reader = sseResp.body!.getReader();

      await fetch(`${url}/api/actions/post`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ swarm_id: sid, agent: "coordinator", text: "SSE live test" }),
      });

      let text = "";
      for (let i = 0; i < 4; i++) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
        if (text.includes("SSE live test")) break;
      }
      assert.ok(text.includes("SSE live test"), `Expected SSE frame to include message, got: ${text}`);
      controller.abort();
    } finally {
      await server.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
