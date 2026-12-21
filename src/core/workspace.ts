import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SwarmError, type WorkspaceMode } from "./types.js";

function runGit(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
  } catch (err: unknown) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr = e.stderr ? e.stderr.toString().trim() : e.message ?? "git command failed";
    throw new SwarmError("GIT_WORKSPACE_ERROR", `git ${args.join(" ")} failed: ${stderr}`, 400);
  }
}

export function findGitRoot(dir: string): string | null {
  try {
    return runGit(["rev-parse", "--show-toplevel"], dir);
  } catch {
    return null;
  }
}

export function workspaceBranchName(swarmId: string, memberName: string): string {
  const safeSwarm = swarmId.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `swarm/${safeSwarm}/${memberName}`;
}

export function provisionWorkspace(
  mode: WorkspaceMode,
  callerWorkspace: string,
  swarmId: string,
  memberName: string,
  swarmDir: string,
): string {
  const resolvedCaller = path.resolve(callerWorkspace);
  if (mode === "inherit") {
    return resolvedCaller;
  }

  const gitRoot = findGitRoot(resolvedCaller);
  if (!gitRoot) {
    throw new SwarmError(
      "NOT_A_GIT_REPO",
      `Cannot create "${mode}" workspace for "${memberName}": "${resolvedCaller}" is not inside a Git repository`,
      400,
    );
  }

  const workspacesRoot = path.join(swarmDir, "workspaces");
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const wsDir = path.join(workspacesRoot, memberName);

  if (fs.existsSync(wsDir)) {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }

  if (mode === "share") {
    const branch = workspaceBranchName(swarmId, memberName);
    try {
      runGit(["worktree", "add", "-b", branch, wsDir, "HEAD"], gitRoot);
      return path.resolve(wsDir);
    } catch (err) {
      if (fs.existsSync(wsDir)) {
        fs.rmSync(wsDir, { recursive: true, force: true });
      }
      throw err;
    }
  }

  if (mode === "branch") {
    try {
      runGit(["clone", "--local", gitRoot, wsDir], workspacesRoot);
      return path.resolve(wsDir);
    } catch (err) {
      if (fs.existsSync(wsDir)) {
        fs.rmSync(wsDir, { recursive: true, force: true });
      }
      throw err;
    }
  }

  throw new SwarmError("INVALID_WORKSPACE_MODE", `Unsupported workspace mode "${mode}"`, 400);
}

export function cleanupWorkspace(
  mode: WorkspaceMode,
  wsPath: string,
  originWorkspace: string,
  swarmId: string,
  memberName: string,
): { removed: boolean; warning?: string } {
  if (mode === "inherit") {
    return { removed: false };
  }

  let warning: string | undefined;
  const resolvedWs = path.resolve(wsPath);

  if (mode === "share") {
    const gitRoot = findGitRoot(originWorkspace);
    if (gitRoot) {
      try {
        runGit(["worktree", "remove", "--force", resolvedWs], gitRoot);
      } catch (err) {
        warning = err instanceof Error ? err.message : String(err);
      }
      try {
        runGit(["worktree", "prune"], gitRoot);
      } catch {
        // ignore prune failures
      }
      const branch = workspaceBranchName(swarmId, memberName);
      try {
        runGit(["branch", "-D", branch], gitRoot);
      } catch {
        // branch may already be removed or checked out elsewhere
      }
    }
    if (fs.existsSync(resolvedWs)) {
      fs.rmSync(resolvedWs, { recursive: true, force: true });
    }
    return { removed: true, warning };
  }

  if (mode === "branch") {
    if (fs.existsSync(resolvedWs)) {
      fs.rmSync(resolvedWs, { recursive: true, force: true });
    }
    return { removed: true };
  }

  return { removed: false };
}
