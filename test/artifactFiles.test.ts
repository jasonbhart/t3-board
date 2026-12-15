import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { materializeArtifacts, resolveArtifactPath, slugify } from "../src/runtime/artifactFiles.ts";

function makeRepo(): { readonly tmp: string; readonly repo: string; readonly git: (...args: string[]) => string } {
  const tmp = mkdtempSync(join(tmpdir(), "t3-board-artifacts-"));
  const repo = join(tmp, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-b", "main", repo]);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "# main\n", "utf8");
  git("add", ".");
  git("commit", "-m", "main commit");
  return { tmp, repo, git };
}

const VARS = { date: "2026-12-14", issue: 42, slug: "fix-it" };

describe("slugify", () => {
  it("lowercases and dashes runs of non [a-z0-9]", () => {
    assert.equal(slugify("Fix: Ümlaut & Co!!"), "fix-mlaut-co");
  });

  it("falls back to untitled for an empty result", () => {
    assert.equal(slugify("日本語"), "untitled");
  });

  it("cuts to 50 characters without a trailing dash", () => {
    const title = "abcd ".repeat(12); // 60 characters
    assert.equal(title.length, 60);
    const slug = slugify(title);
    assert.ok(slug.length <= 50, `length ${slug.length}`);
    assert.ok(!slug.endsWith("-"), slug);
  });
});

describe("resolveArtifactPath", () => {
  it("resolveArtifactPath rejects escapes", () => {
    const { tmp, repo } = makeRepo();
    try {
      assert.throws(() => resolveArtifactPath("../x.md", VARS, repo), /outside the worktree/);
      assert.throws(() => resolveArtifactPath("/etc/x.md", VARS, repo), /outside the worktree/);
      const p = resolveArtifactPath("docs/{date}-{slug}.md", VARS, repo);
      assert.equal(p, join(repo, "docs", "2026-12-14-fix-it.md"));
      assert.equal(resolveArtifactPath("docs/{issue}.md", VARS, repo), join(repo, "docs", "42.md"));
      assert.throws(() => resolveArtifactPath(".git/hooks/pre-commit", VARS, repo), /outside the worktree/);
      assert.throws(() => resolveArtifactPath("sub/.GIT/x.md", VARS, repo), /outside the worktree/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects a parent directory that is a symlink out of the worktree, and a target that is a symlink", () => {
    const { tmp, repo } = makeRepo();
    try {
      const outside = join(tmp, "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(repo, "docs"), "dir");
      assert.throws(() => resolveArtifactPath("docs/{slug}.md", VARS, repo), /outside the worktree/);

      mkdirSync(join(repo, "notes"));
      writeFileSync(join(repo, "notes", "real.md"), "x", "utf8");
      symlinkSync(join(repo, "notes", "real.md"), join(repo, "notes", "fix-it.md"));
      assert.throws(() => resolveArtifactPath("notes/{slug}.md", VARS, repo), /outside the worktree/);

      // A dangling symlink on the way is refused, not left to fail at mkdir.
      symlinkSync(join(tmp, "nowhere"), join(repo, "gone"));
      assert.throws(() => resolveArtifactPath("gone/sub/{slug}.md", VARS, repo), /outside the worktree/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("rejects a symlinked directory that leads into .git (F-AG1)", () => {
    const { tmp, repo } = makeRepo();
    try {
      mkdirSync(join(repo, "docs"));
      symlinkSync(join("..", ".git", "hooks"), join(repo, "docs", "specs"), "dir");
      assert.throws(() => resolveArtifactPath("docs/specs/{slug}.md", VARS, repo), /outside the worktree/);
      assert.throws(() => resolveArtifactPath("docs/specs/sub/{slug}.md", VARS, repo), /outside the worktree/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("materializeArtifacts", () => {
  it("commits through a symlinked worktree root (F-AG2)", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      const link = join(tmp, "link");
      symlinkSync(repo, link, "dir");
      const path = resolveArtifactPath("docs/{slug}.md", VARS, link);
      const res = materializeArtifacts({ worktreePath: link, files: [{ path, markdown: "# Spec\n" }], message: "Add spec for #42" });
      assert.equal(res.error, undefined);
      assert.equal(res.committed, true);
      assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n"), ["docs/fix-it.md"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("creates one commit containing both files, and skips identical files on a second call", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      const files = [
        { path: resolveArtifactPath("docs/specs/{slug}.md", VARS, repo), markdown: "# Spec\n" },
        { path: resolveArtifactPath("docs/plans/{slug}.md", VARS, repo), markdown: "# Plan\n" },
      ];
      const first = materializeArtifacts({ worktreePath: repo, files, message: "Add spec and plan for #42" });
      assert.equal(first.committed, true);
      assert.equal(first.written.length, 2);
      assert.equal(first.skipped.length, 0);
      assert.equal(first.error, undefined);
      assert.equal(git("rev-list", "--count", "HEAD"), "2");
      assert.equal(git("log", "-1", "--format=%s"), "Add spec and plan for #42");
      const changed = git("show", "--name-only", "--format=", "HEAD").split("\n").sort();
      assert.deepEqual(changed, ["docs/plans/fix-it.md", "docs/specs/fix-it.md"]);
      assert.equal(readFileSync(files[0]!.path, "utf8"), "# Spec\n");

      const again = materializeArtifacts({ worktreePath: repo, files, message: "Add spec and plan for #42" });
      assert.equal(again.committed, false);
      assert.equal(again.written.length, 0);
      assert.equal(again.skipped.length, 2);
      assert.equal(git("rev-list", "--count", "HEAD"), "2");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads paths literally, so a bracketed name never pulls an unrelated file into the commit", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      mkdirSync(join(repo, "docs"));
      writeFileSync(join(repo, "docs", "x.md"), "user work\n", "utf8");
      const path = resolveArtifactPath("docs/[x].md", VARS, repo);
      const res = materializeArtifacts({ worktreePath: repo, files: [{ path, markdown: "# Spec\n" }], message: "Add spec for #42" });
      assert.equal(res.committed, true, res.error);
      assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n"), ["docs/[x].md"]);
      assert.equal(git("status", "--porcelain"), "?? docs/x.md");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("commits identical-but-uncommitted files on a later call (resume after a failed commit)", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      const hook = join(repo, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", "utf8");
      chmodSync(hook, 0o755);
      const files = [
        { path: resolveArtifactPath("docs/{slug}.md", VARS, repo), markdown: "# Spec\n" },
        { path: resolveArtifactPath("plans/{slug}.md", VARS, repo), markdown: "# Plan\n" },
      ];
      const failed = materializeArtifacts({ worktreePath: repo, files, message: "Add spec and plan for #42" });
      assert.equal(failed.committed, false);
      assert.deepEqual(failed.uncommitted, files.map((f) => f.path));
      rmSync(hook);
      const again = materializeArtifacts({ worktreePath: repo, files, message: "Add spec and plan for #42" });
      assert.equal(again.committed, true, again.error);
      assert.equal(again.written.length, 0);
      assert.equal(again.skipped.length, 2);
      assert.deepEqual(again.uncommitted, []);
      assert.equal(git("rev-list", "--count", "HEAD"), "2");
      assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["docs/fix-it.md", "plans/fix-it.md"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("times out a hanging hook as committed false", { skip: process.platform === "win32" }, () => {
    const { tmp, repo } = makeRepo();
    try {
      const hook = join(repo, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\nsleep 5\nexit 0\n", "utf8");
      chmodSync(hook, 0o755);
      const path = resolveArtifactPath("docs/{slug}.md", VARS, repo);
      const started = Date.now();
      const res = materializeArtifacts({
        worktreePath: repo,
        files: [{ path, markdown: "# Spec\n" }],
        message: "Add spec for #42",
        timeoutMs: 500,
      });
      assert.ok(Date.now() - started < 4000);
      assert.equal(res.committed, false);
      assert.deepEqual(res.uncommitted, [path]);
      assert.match(res.error ?? "", /ETIMEDOUT|timed out/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports a gitignored path as ignored, written but not committed, and still commits the others", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      writeFileSync(join(repo, ".gitignore"), "docs/\n", "utf8");
      git("add", ".gitignore");
      git("commit", "-m", "ignore docs");
      const ignoredPath = resolveArtifactPath("docs/{slug}.md", VARS, repo);
      const only = materializeArtifacts({
        worktreePath: repo,
        files: [{ path: ignoredPath, markdown: "# Spec\n" }],
        message: "Add spec for #42",
      });
      assert.equal(only.committed, false);
      assert.deepEqual(only.ignored, [ignoredPath]);
      assert.deepEqual(only.uncommitted, []);
      assert.equal(only.error, undefined);
      assert.equal(existsSync(ignoredPath), true);
      assert.equal(git("rev-list", "--count", "HEAD"), "2");

      const planPath = resolveArtifactPath("plans/{slug}.md", VARS, repo);
      const both = materializeArtifacts({
        worktreePath: repo,
        files: [
          { path: ignoredPath, markdown: "# Spec\n" },
          { path: planPath, markdown: "# Plan\n" },
        ],
        message: "Add spec and plan for #42",
      });
      assert.equal(both.committed, true, both.error);
      assert.deepEqual(both.ignored, [ignoredPath]);
      assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n"), ["plans/fix-it.md"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns committed false and leaves the files written when a pre-commit hook fails", () => {
    const { tmp, repo, git } = makeRepo();
    try {
      const hook = join(repo, ".git", "hooks", "pre-commit");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", "utf8");
      chmodSync(hook, 0o755);
      const path = resolveArtifactPath("docs/{slug}.md", VARS, repo);
      const res = materializeArtifacts({
        worktreePath: repo,
        files: [{ path, markdown: "# Spec\n" }],
        message: "Add spec for #42",
      });
      assert.equal(res.committed, false);
      assert.equal(res.written.length, 1);
      assert.ok(res.error);
      assert.equal(existsSync(path), true);
      assert.equal(git("rev-list", "--count", "HEAD"), "1");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
