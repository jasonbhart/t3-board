import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** A filename-safe slug of an issue title: `[a-z0-9]` runs joined by `-`, at most 50 characters. */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/, "");
  return slug || "untitled";
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** Every git call: literal pathspecs, no prompts, and a hard timeout so a hung hook cannot freeze the server. */
export const GIT_TIMEOUT_MS = 60_000;

function runGit(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
  });
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function outside(template: string): Error {
  return new Error(`Artifact path "${template}" is outside the worktree.`);
}

/** Throws unless `target` (absolute) is a non-symlink file location whose real parent lies inside the worktree. */
function assertInsideWorktree(target: string, worktreePath: string, label: string): void {
  const root = resolve(worktreePath);
  if (!isInside(root, target)) throw outside(label);
  // Never write into git's own directory (hooks, config): refuse any `.git` segment.
  const hasGitSegment = (rel: string) => rel.split(sep).some((seg) => seg.toLowerCase() === ".git");
  if (hasGitSegment(relative(root, target))) throw outside(label);
  // A symlinked directory on the way could point anywhere: compare real paths with real paths.
  const realRoot = realpathSync(root);
  let parent = dirname(target);
  while (!existsSync(parent)) {
    // `existsSync` follows links: a dangling symlink on the way is refused here, not left to fail at mkdir.
    if (isSymlink(parent)) throw outside(label);
    parent = dirname(parent);
  }
  const realParent = realpathSync(parent);
  if (realParent !== realRoot && !isInside(realRoot, realParent)) throw outside(label);
  // A symlink inside the worktree can still lead into `.git`: check the real path as well.
  if (hasGitSegment(relative(realRoot, realParent))) throw outside(label);
  if (isSymlink(target)) throw outside(label);
}

/**
 * Fills `{date}`, `{issue}` and `{slug}` into a column's path template and returns the absolute
 * path inside the worktree. Throws `outside the worktree` for anything that could land elsewhere.
 */
export function resolveArtifactPath(
  template: string,
  vars: { readonly date: string; readonly issue: number | string; readonly slug: string },
  worktreePath: string,
): string {
  const p = template
    .replaceAll("{date}", vars.date)
    .replaceAll("{issue}", String(vars.issue))
    .replaceAll("{slug}", vars.slug);
  if (isAbsolute(p) || p.startsWith("\\") || /^[A-Za-z]:/.test(p) || p.includes("\0")) throw outside(template);
  const target = resolve(worktreePath, p);
  assertInsideWorktree(target, worktreePath, template);
  return target;
}

export interface MaterializeResult {
  readonly committed: boolean;
  readonly written: readonly string[];
  readonly skipped: readonly string[];
  /** Target paths that are on disk but not committed after this call (untracked or differing from HEAD). */
  readonly uncommitted: readonly string[];
  /** Target paths the repository's gitignore excludes: written, never committed (the user's gitignore wins). */
  readonly ignored: readonly string[];
  readonly error?: string;
}

function errorText(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
  return text.trim() || (err instanceof Error ? err.message : String(err));
}

/**
 * Writes artifact files into a worktree and commits them in one commit. Writing skips a file whose
 * content is already identical (resume); whether to commit is decided from git state, so a file left
 * uncommitted by an earlier failed commit is committed now. Hooks run as normal; a failed or timed-out
 * commit leaves the files written and lists them in `uncommitted`.
 */
export function materializeArtifacts(input: {
  readonly worktreePath: string;
  readonly files: readonly { readonly path: string; readonly markdown: string }[];
  readonly message: string;
  /** Per git call; defaults to `GIT_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}): MaterializeResult {
  const { worktreePath, files, message, timeoutMs } = input;
  const written: string[] = [];
  const skipped: string[] = [];
  const git = (args: readonly string[]) => runGit(worktreePath, args, timeoutMs);
  try {
    for (const file of files) {
      const target = resolve(worktreePath, file.path);
      assertInsideWorktree(target, worktreePath, file.path);
      if (existsSync(target) && readFileSync(target, "utf8") === file.markdown) {
        skipped.push(file.path);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.markdown, "utf8");
      written.push(file.path);
    }
  } catch (err) {
    return { committed: false, written, skipped, uncommitted: written, ignored: [], error: errorText(err) };
  }

  const pending: string[] = [];
  const ignored: string[] = [];
  try {
    for (const file of [...written, ...skipped]) {
      // `git check-ignore` rejects literal pathspecs, so the ignore check is `status --ignored` ("!! path").
      const status = git([
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignored=matching",
        "--",
        resolve(worktreePath, file),
      ]);
      if (status.split("\n").some((line) => line.startsWith("!! "))) ignored.push(file);
      else if (status.trim() !== "") pending.push(file);
    }
  } catch (err) {
    // Unknown git state: treat everything just written as uncommitted.
    return { committed: false, written, skipped, uncommitted: written, ignored, error: errorText(err) };
  }
  if (pending.length === 0) return { committed: false, written, skipped, uncommitted: [], ignored };

  const paths = pending.map((p) => resolve(worktreePath, p));
  try {
    git(["add", "--", ...paths]);
    // Commit only these paths, so anything else already staged in the worktree stays out.
    git(["commit", "-m", message, "--", ...paths]);
  } catch (err) {
    return { committed: false, written, skipped, uncommitted: pending, ignored, error: errorText(err) };
  }
  return { committed: true, written, skipped, uncommitted: [], ignored };
}

/** True when `dir` is inside a git work tree (false for a missing directory). */
export function isGitWorkTree(dir: string): boolean {
  try {
    return runGit(dir, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}
