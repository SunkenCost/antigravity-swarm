import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SwarmEngine } from "../src/core/engine.js";
import { SwarmError } from "../src/core/types.js";

function initTempGitRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-git-repo-"));
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["config", "user.name", "Swarm Test"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello swarm\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore", windowsHide: true });
  return repoDir;
}

describe("Git workspace isolation (share worktree & branch clone + kill cleanup)", () => {
  it("creates real git worktree for share and git clone for branch, then removes them on kill", () => {
    const repoDir = initTempGitRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-ws-data-"));
    try {
      const engine = new SwarmEngine({ dataDir });
      const sid = engine.createSwarm({ title: "Git Isolation", workspace: repoDir }).swarm_id;

      const shareRes = engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "author-share",
        workspace: "share",
        brief: "Edit in worktree",
      });
      const shareWs = (shareRes.added as Array<{ workspace: string }>)[0].workspace;
      assert.ok(fs.existsSync(path.join(shareWs, "README.md")), "share worktree has repo files");
      assert.notEqual(path.resolve(shareWs), path.resolve(repoDir));

      const branchRes = engine.dispatchSwarm(sid, "coordinator", {
        action: "add",
        name: "author-branch",
        workspace: "branch",
        brief: "Edit in clone",
      });
      const branchWs = (branchRes.added as Array<{ workspace: string }>)[0].workspace;
      assert.ok(fs.existsSync(path.join(branchWs, "README.md")), "branch clone has repo files");
      assert.ok(fs.existsSync(path.join(branchWs, ".git")), "branch clone has .git");

      engine.dispatchSwarm(sid, "coordinator", { action: "kill", name: "author-share" });
      assert.ok(!fs.existsSync(shareWs), "share worktree directory removed on kill");

      engine.dispatchSwarm(sid, "coordinator", { action: "kill", name: "author-branch" });
      assert.ok(!fs.existsSync(branchWs), "branch clone directory removed on kill");
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("fails gracefully when workspace is not a git repo", () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-nongit-"));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agswarm-nongit-data-"));
    try {
      const engine = new SwarmEngine({ dataDir });
      const sid = engine.createSwarm({ title: "Non-Git", workspace: nonGitDir }).swarm_id;

      assert.throws(
        () =>
          engine.dispatchSwarm(sid, "coordinator", {
            action: "add",
            name: "bad-share",
            workspace: "share",
            brief: "Should fail",
          }),
        (e: unknown) => e instanceof SwarmError && e.code === "NOT_A_GIT_REPO",
      );

      assert.equal(engine.ensureSwarm(sid).members["bad-share"], undefined);
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
