import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProvisionedWorktree {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseSha: string;
}

export interface ProvisionWorktreeInput {
  readonly repoDir: string;
  readonly scope: string;
  readonly cardKey: string;
  /** When fixing an existing PR, check out its exact branch instead of creating a new one. */
  readonly targetBranch?: string | null;
  /** Expected commit SHA when targeting an existing PR (verified on checkout/reuse). */
  readonly expectedHeadSha?: string | null;
}

export interface WorktreeProvisioner {
  provision(input: ProvisionWorktreeInput): Promise<ProvisionedWorktree>;
  remove(repoDir: string, worktreePath: string): Promise<void>;
}

function normalizePathForCompare(p: string): string {
  let resolved = resolve(p);
  if (existsSync(resolved)) {
    try {
      resolved = realpathSync(resolved);
    } catch {
      // Keep resolved path
    }
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Works on modern Git (>=2.31) AND older remote Linux Git builds lacking `--path-format=absolute`. */
async function resolveGitCommonDir(dir: string): Promise<string> {
  try {
    const out = (
      await execFileAsync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
        encoding: "utf8",
      })
    ).stdout.trim();
    if (out) return normalizePathForCompare(out);
  } catch {
    // Fallback for Git < 2.31
  }
  const rel = (
    await execFileAsync("git", ["-C", dir, "rev-parse", "--git-common-dir"], { encoding: "utf8" })
  ).stdout.trim();
  return normalizePathForCompare(resolve(dir, rel));
}

async function isWorktreeDirty(dir: string): Promise<boolean> {
  const status = (
    await execFileAsync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" })
  ).stdout.trim();
  return status.length > 0;
}

/**
 * Real `git worktree` provisioner with strict safety checks:
 * - Resolves absolute paths under `~/.t3-board/worktrees/<scope-hash>/<key>` (no collisions, never literal `~`).
 * - Fresh builds branch from `origin/<defaultBranch>` / local default branch (fails closed on dirty ambiguous HEAD).
 * - `Fix PR` checks out the PR's exact `targetBranch`, verifies cleanliness before switching, and checks `expectedHeadSha`.
 * - Reusing an existing directory verifies `git-common-dir` matches the owning repository.
 */
export class GitWorktreeProvisioner implements WorktreeProvisioner {
  private readonly baseDir: string;

  constructor(baseDir = join(homedir(), ".t3-board", "worktrees")) {
    this.baseDir = resolve(baseDir);
  }

  async provision(input: ProvisionWorktreeInput): Promise<ProvisionedWorktree> {
    const repoRoot = (
      await execFileAsync("git", ["-C", input.repoDir, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
      })
    ).stdout.trim();

    const repoCommonDir = await resolveGitCommonDir(repoRoot);

    const scopeHash = createHash("sha256").update(input.scope).digest("hex").slice(0, 10);
    const safeScope = `${input.scope.replace(/[^a-zA-Z0-9._-]+/g, "-")}-${scopeHash}`;
    const safeKey = input.cardKey.replace(/[^a-zA-Z0-9._-]+/g, "").toLowerCase() || "task";
    const branchName = input.targetBranch?.trim() || `t3-board/${safeKey}`;
    const worktreePath = resolve(join(this.baseDir, safeScope, safeKey));

    mkdirSync(resolve(join(this.baseDir, safeScope)), { recursive: true });

    if (existsSync(worktreePath)) {
      const wtCommonDir = await resolveGitCommonDir(worktreePath);
      if (wtCommonDir !== repoCommonDir) {
        throw new Error(
          `Worktree path ${worktreePath} belongs to a different git repository (${wtCommonDir} !== ${repoCommonDir}).`,
        );
      }
      const currentBranch = (
        await execFileAsync("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], {
          encoding: "utf8",
        })
      ).stdout.trim();
      const dirty = await isWorktreeDirty(worktreePath);
      if (currentBranch !== branchName) {
        if (dirty) {
          throw new Error(
            `Worktree ${worktreePath} has uncommitted changes on branch '${currentBranch}'; commit, stash, or discard worktree before switching to '${branchName}'.`,
          );
        }
        await execFileAsync("git", ["-C", worktreePath, "checkout", branchName], { encoding: "utf8" });
      }
      const wtHead = (
        await execFileAsync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" })
      ).stdout.trim();
      if (input.expectedHeadSha && !wtHead.startsWith(input.expectedHeadSha) && !input.expectedHeadSha.startsWith(wtHead)) {
        if (dirty) {
          throw new Error(
            `Worktree ${worktreePath} is dirty and at ${wtHead.slice(0, 8)} instead of expected PR head ${input.expectedHeadSha.slice(0, 8)}.`,
          );
        }
        try {
          await execFileAsync("git", ["-C", repoRoot, "fetch", "origin", `${branchName}:refs/remotes/origin/${branchName}`], {
            encoding: "utf8",
          });
          await execFileAsync("git", ["-C", worktreePath, "merge", "--ff-only", `origin/${branchName}`], {
            encoding: "utf8",
          });
        } catch {
          throw new Error(
            `Worktree branch '${branchName}' is at ${wtHead.slice(0, 8)}, which does not match PR head ${input.expectedHeadSha.slice(0, 8)}.`,
          );
        }
        const refreshedHead = (
          await execFileAsync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" })
        ).stdout.trim();
        if (!refreshedHead.startsWith(input.expectedHeadSha) && !input.expectedHeadSha.startsWith(refreshedHead)) {
          throw new Error(
            `Worktree branch '${branchName}' is at ${refreshedHead.slice(0, 8)}, expected PR head ${input.expectedHeadSha.slice(0, 8)}.`,
          );
        }
        return { worktreePath, branchName, baseSha: refreshedHead };
      }
      return { worktreePath, branchName, baseSha: wtHead };
    }

    let localBranchExists = false;
    try {
      await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", `refs/heads/${branchName}`]);
      localBranchExists = true;
    } catch {
      localBranchExists = false;
    }

    if (localBranchExists) {
      await execFileAsync("git", ["-C", repoRoot, "worktree", "add", worktreePath, branchName], {
        encoding: "utf8",
      });
      const head = (
        await execFileAsync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" })
      ).stdout.trim();
      if (input.expectedHeadSha && !head.startsWith(input.expectedHeadSha) && !input.expectedHeadSha.startsWith(head)) {
        await this.remove(repoRoot, worktreePath).catch(() => {});
        throw new Error(
          `Local branch '${branchName}' is at ${head.slice(0, 8)}, expected PR head ${input.expectedHeadSha.slice(0, 8)}.`,
        );
      }
      return { worktreePath, branchName, baseSha: head };
    }

    if (input.targetBranch) {
      try {
        await execFileAsync(
          "git",
          ["-C", repoRoot, "fetch", "origin", `${branchName}:refs/remotes/origin/${branchName}`],
          { encoding: "utf8" },
        );
        await execFileAsync(
          "git",
          ["-C", repoRoot, "worktree", "add", "-b", branchName, worktreePath, `origin/${branchName}`],
          { encoding: "utf8" },
        );
        const head = (
          await execFileAsync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" })
        ).stdout.trim();
        if (input.expectedHeadSha && !head.startsWith(input.expectedHeadSha) && !input.expectedHeadSha.startsWith(head)) {
          await this.remove(repoRoot, worktreePath).catch(() => {});
          throw new Error(
            `Fetched PR branch '${branchName}' is at ${head.slice(0, 8)}, expected ${input.expectedHeadSha.slice(0, 8)}.`,
          );
        }
        return { worktreePath, branchName, baseSha: head };
      } catch (err) {
        throw new Error(
          `Could not check out PR branch '${branchName}' from origin: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Fresh build: refresh remote-tracking refs so we branch from what is merged on the remote now
    // (e.g. a just-merged dependency), not whatever this clone last fetched. Best-effort: offline or
    // remote-less repos fall back to the local refs.
    await execFileAsync("git", ["-C", repoRoot, "fetch", "--quiet", "origin"], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).catch(() => {});

    // Resolve explicit default base ref (fail closed if ambiguous & dirty)
    const baseRef = await this.resolveDefaultBaseRef(repoRoot);
    const baseSha = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", baseRef], { encoding: "utf8" })
    ).stdout.trim();

    await execFileAsync(
      "git",
      ["-C", repoRoot, "worktree", "add", "-b", branchName, worktreePath, baseSha],
      { encoding: "utf8" },
    );
    return { worktreePath, branchName, baseSha };
  }

  async remove(repoDir: string, worktreePath: string): Promise<void> {
    if (!existsSync(worktreePath)) return;
    await execFileAsync("git", ["-C", repoDir, "worktree", "remove", "--force", worktreePath], {
      encoding: "utf8",
    });
  }

  private async resolveDefaultBaseRef(repoRoot: string): Promise<string> {
    const candidates = [
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
      "refs/heads/main",
      "refs/heads/master",
    ];
    for (const ref of candidates) {
      try {
        await execFileAsync("git", ["-C", repoRoot, "rev-parse", "--verify", ref]);
        return ref;
      } catch {
        // Try next candidate
      }
    }
    // Fail closed if the repo has uncommitted changes and no identifiable default branch
    if (await isWorktreeDirty(repoRoot)) {
      throw new Error(
        "Cannot determine a clean default base branch (no origin/HEAD, main, or master, and current working tree is dirty).",
      );
    }
    const currentBranch = (
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
      })
    ).stdout.trim();
    if (!currentBranch || currentBranch === "HEAD") {
      throw new Error("Cannot determine a default base branch from a detached HEAD.");
    }
    return `refs/heads/${currentBranch}`;
  }
}

export class MockWorktreeProvisioner implements WorktreeProvisioner {
  readonly provisioned: ProvisionedWorktree[] = [];
  readonly removed: string[] = [];
  provisionDelayMs = 0;

  async provision(input: ProvisionWorktreeInput): Promise<ProvisionedWorktree> {
    if (this.provisionDelayMs > 0) await new Promise((r) => setTimeout(r, this.provisionDelayMs));
    const scopeHash = createHash("sha256").update(input.scope).digest("hex").slice(0, 8);
    const safeScope = `${input.scope.replace(/[^a-zA-Z0-9._-]+/g, "-")}-${scopeHash}`;
    const safeKey = input.cardKey.replace(/[^a-zA-Z0-9._-]+/g, "").toLowerCase() || "task";
    const result: ProvisionedWorktree = {
      worktreePath: resolve(join(homedir(), ".t3-board", "worktrees", safeScope, safeKey)),
      branchName: input.targetBranch?.trim() || `t3-board/${safeKey}`,
      baseSha: input.expectedHeadSha ?? "000000000000000000000000000000000000demo",
    };
    this.provisioned.push(result);
    return result;
  }

  async remove(_repoDir: string, worktreePath: string): Promise<void> {
    this.removed.push(worktreePath);
  }
}
