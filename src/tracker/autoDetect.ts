import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ParsedGitRemote {
  readonly forge: "github" | "gitlab" | "bitbucket" | "other";
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly url: string;
}

export interface RepoBoardConfigFile {
  readonly tracker?: "auto" | "github" | "memory";
  readonly repo?: string;
}

export interface ProjectEnvironmentDetection {
  readonly projectDir: string;
  readonly remote: ParsedGitRemote | null;
  readonly repoConfig: RepoBoardConfigFile | null;
}

/**
 * Resolve active project directory following T3 Code's script injection convention:
 * explicit `--project-dir` -> `T3CODE_PROJECT_ROOT` -> `T3CODE_WORKTREE_PATH` -> `cwd`.
 */
export function resolveProjectDir(
  explicitDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  cwd: string = process.cwd(),
): string {
  const candidate = explicitDir ?? env["T3CODE_PROJECT_ROOT"] ?? env["T3CODE_WORKTREE_PATH"] ?? cwd;
  return candidate.trim() || cwd;
}

export function parseGitRemoteUrl(rawUrl: string): ParsedGitRemote | null {
  const url = rawUrl.trim();
  if (!url) return null;

  const sshScp = /^(?:[^@]+@)?([^:/]+):([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  const stdUrl = /^(?:https?|ssh):\/\/(?:[^@]+@)?([^/]+)\/([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  const match = stdUrl ?? sshScp;
  if (!match?.[1] || !match[2] || !match[3]) return null;

  const host = match[1].toLowerCase();
  const owner = match[2];
  const repo = match[3].replace(/\.git$/i, "");

  let forge: ParsedGitRemote["forge"] = "other";
  if (host === "github.com" || host.endsWith(".github.com") || host.includes("github")) {
    forge = "github";
  } else if (host === "gitlab.com" || host.includes("gitlab")) {
    forge = "gitlab";
  } else if (host === "bitbucket.org" || host.includes("bitbucket")) {
    forge = "bitbucket";
  }

  return { forge, host, owner, repo, url };
}

export function readRepoBoardConfig(projectDir: string): RepoBoardConfigFile | null {
  const file = join(projectDir, ".t3-board.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RepoBoardConfigFile;
  } catch {
    return null;
  }
}

export function detectGitRemoteForDir(projectDir: string): ParsedGitRemote | null {
  try {
    const origin = execFileSync("git", ["-C", projectDir, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = parseGitRemoteUrl(origin);
    if (parsed) return parsed;
  } catch {
    // Fall back to first available remote
  }
  try {
    const remotes = execFileSync("git", ["-C", projectDir, "remote"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean);
    for (const name of remotes) {
      const url = execFileSync("git", ["-C", projectDir, "remote", "get-url", name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const parsed = parseGitRemoteUrl(url);
      if (parsed) return parsed;
    }
  } catch {
    // Not a git repo
  }
  return null;
}

export function detectProjectEnvironment(explicitDir?: string): ProjectEnvironmentDetection {
  const projectDir = resolveProjectDir(explicitDir);
  return {
    projectDir,
    remote: detectGitRemoteForDir(projectDir),
    repoConfig: readRepoBoardConfig(projectDir),
  };
}
