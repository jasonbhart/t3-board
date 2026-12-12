import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * Resolve active project directory following T3 Code's script injection convention:
 * explicit `--project-dir` -> `T3CODE_PROJECT_ROOT` -> `T3CODE_WORKTREE_PATH` -> `cwd`.
 */
export function resolveProjectDir(explicitDir, env = process.env, cwd = process.cwd()) {
    const candidate = explicitDir ?? env["T3CODE_PROJECT_ROOT"] ?? env["T3CODE_WORKTREE_PATH"] ?? cwd;
    return candidate.trim() || cwd;
}
export function parseGitRemoteUrl(rawUrl) {
    const url = rawUrl.trim();
    if (!url)
        return null;
    const sshScp = /^(?:[^@]+@)?([^:/]+):([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
    const stdUrl = /^(?:https?|ssh):\/\/(?:[^@]+@)?([^/]+)\/([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
    const match = stdUrl ?? sshScp;
    if (!match?.[1] || !match[2] || !match[3])
        return null;
    const host = match[1].toLowerCase();
    const owner = match[2];
    const repo = match[3].replace(/\.git$/i, "");
    let forge = "other";
    if (host === "github.com" || host.endsWith(".github.com") || host.includes("github")) {
        forge = "github";
    }
    else if (host === "gitlab.com" || host.includes("gitlab")) {
        forge = "gitlab";
    }
    else if (host === "bitbucket.org" || host.includes("bitbucket")) {
        forge = "bitbucket";
    }
    return { forge, host, owner, repo, url };
}
export function readRepoBoardConfig(projectDir) {
    const file = join(projectDir, ".t3-board.json");
    if (!existsSync(file))
        return null;
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    }
    catch {
        return null;
    }
}
export function detectGitRemoteForDir(projectDir) {
    try {
        const origin = execFileSync("git", ["-C", projectDir, "remote", "get-url", "origin"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const parsed = parseGitRemoteUrl(origin);
        if (parsed)
            return parsed;
    }
    catch {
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
            if (parsed)
                return parsed;
        }
    }
    catch {
        // Not a git repo
    }
    return null;
}
export function detectProjectEnvironment(explicitDir) {
    const projectDir = resolveProjectDir(explicitDir);
    return {
        projectDir,
        remote: detectGitRemoteForDir(projectDir),
        repoConfig: readRepoBoardConfig(projectDir),
    };
}
