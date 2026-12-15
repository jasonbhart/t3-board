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

function outside(template: string): Error {
  return new Error(`Artifact path "${template}" is outside the worktree.`);
}

/** Throws unless `target` (absolute) is a non-symlink file location whose real parent lies inside the worktree. */
function assertInsideWorktree(target: string, worktreePath: string, label: string): void {
  const root = resolve(worktreePath);
  if (!isInside(root, target)) throw outside(label);
  // A symlinked directory on the way could point anywhere: compare real paths with real paths.
  const realRoot = realpathSync(root);
  let parent = dirname(target);
  while (!existsSync(parent)) parent = dirname(parent);
  const realParent = realpathSync(parent);
  if (realParent !== realRoot && !isInside(realRoot, realParent)) throw outside(label);
  let isLink = false;
  try {
    isLink = lstatSync(target).isSymbolicLink();
  } catch {
    // The target does not exist yet.
  }
  if (isLink) throw outside(label);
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
  readonly error?: string;
}

function errorText(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
  return text.trim() || (err instanceof Error ? err.message : String(err));
}

/**
 * Writes artifact files into a worktree and commits them in one commit. A file whose content is
 * already identical is skipped (resume). Hooks run as normal; a failed commit leaves the files written.
 */
export function materializeArtifacts(input: {
  readonly worktreePath: string;
  readonly files: readonly { readonly path: string; readonly markdown: string }[];
  readonly message: string;
}): MaterializeResult {
  const { worktreePath, files, message } = input;
  const written: string[] = [];
  const skipped: string[] = [];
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
    return { committed: false, written, skipped, error: errorText(err) };
  }
  if (written.length === 0) return { committed: false, written, skipped };
  const paths = written.map((p) => resolve(worktreePath, p));
  try {
    const git = (args: readonly string[]) =>
      execFileSync("git", args, { cwd: worktreePath, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    git(["add", "--", ...paths]);
    // Commit only these paths, so anything else already staged in the worktree stays out.
    git(["commit", "-m", message, "--", ...paths]);
  } catch (err) {
    return { committed: false, written, skipped, error: errorText(err) };
  }
  return { committed: true, written, skipped };
}

/** True when `dir` is inside a git work tree (false for a missing directory). */
export function isGitWorkTree(dir: string): boolean {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}
