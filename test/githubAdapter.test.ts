import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveCardLane } from "../src/domain/stages.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { GitHubTrackerAdapter, resetGitHubRateLimitBreaker } from "../src/tracker/GitHubTrackerAdapter.ts";

describe("GitHubTrackerAdapter v1 correctness, isolation & pinning", () => {
  it("distinguishes closing PRs, isolates pinned active cards by repo, and preserves fresher dependencies across concurrent sync", async () => {
    const runtime = new RuntimeStore(":memory:");
    let syncCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = typeof init?.body === "string" ? init.body : "";

      if (url.endsWith("/graphql") && bodyStr.includes("openIssues:")) {
        // Ensure includeClosedPrs: true and completion timestamps are requested
        assert.match(bodyStr, /includeClosedPrs:\s*true/);
        assert.match(bodyStr, /\bclosedAt\b/);
        assert.match(bodyStr, /\bmergedAt\b/);
        syncCount++;
        const nodes =
          syncCount === 1
            ? [
                {
                  id: "I_issue7",
                  number: 7,
                  title: "Open issue mentioned by unrelated merged PR",
                  body: "Still open!",
                  state: "OPEN",
                  url: "https://github.com/acme/app/issues/7",
                  author: { login: "jason" },
                  createdAt: "2026-12-10T00:00:00Z",
                  updatedAt: "2026-12-12T00:00:00Z",
                  repository: { nameWithOwner: "acme/app" },
                  labels: { nodes: [] },
                  assignees: { nodes: [{ login: "jason" }] },
                  closedByPullRequestsReferences: { nodes: [] },
                  timelineItems: {
                    nodes: [
                      {
                        source: {
                          id: "PR_mention_99",
                          number: 99,
                          url: "https://github.com/acme/app/pull/99",
                          title: "chore: mentions #7 in passing",
                          state: "MERGED",
                          isDraft: false,
                          headRefName: "chore/unrelated",
                          headRefOid: "aaa",
                          repository: { nameWithOwner: "acme/app" },
                          reviewDecision: "APPROVED",
                          mergeable: "MERGEABLE",
                          updatedAt: "2026-12-12T11:00:00Z",
                          mergedAt: "2026-12-12T10:00:00Z",
                          closedAt: "2026-12-12T10:00:00Z",
                          commits: { nodes: [] },
                        },
                      },
                    ],
                  },
                },
              ]
            : [];

        return new Response(
          JSON.stringify({
            data: {
              viewer: { login: "jason" },
              rateLimit: { remaining: 4990, resetAt: "2026-12-12T18:00:00Z" },
              repository: {
                id: "R_repo123",
                openIssues: { nodes },
                closedIssues: { nodes: [] },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/graphql") && bodyStr.includes("nodes(ids:")) {
        // Return a node from a DIFFERENT repository -> MUST be rejected!
        return new Response(
          JSON.stringify({
            data: {
              nodes: [
                {
                  id: "I_foreign",
                  number: 1,
                  title: "Foreign repo issue",
                  body: "",
                  state: "OPEN",
                  url: "https://github.com/other/repo/issues/1",
                  createdAt: "2026-12-10T00:00:00Z",
                  updatedAt: "2026-12-12T00:00:00Z",
                  repository: { nameWithOwner: "other/repo" },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/dependencies/blocked_by")) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("Not found", { status: 404 });
    };

    try {
      const adapter = new GitHubTrackerAdapter({
        owner: "acme",
        repo: "app",
        token: "gho_test",
        runtimeStore: runtime,
        fetchImpl: fakeFetch,
      });

      // Plant an active card in ANOTHER scope -> must NEVER leak into acme/app!
      runtime.claimStep({ scope: "other/repo", cardId: "I_foreign", mode: "build" });

      await adapter.sync();
      const issue = await adapter.getIssue("I_issue7");
      assert.ok(issue);
      assert.equal(issue.author, "jason");
      assert.equal(issue.pullRequests[0]?.isClosingPr, false);
      assert.equal(issue.pullRequests[0]?.updatedAt, "2026-12-12T11:00:00Z");
      assert.equal(issue.pullRequests[0]?.mergedAt, "2026-12-12T10:00:00Z");
      assert.notEqual(deriveCardLane(issue, runtime.getExecution(issue.id)), "done");
      assert.equal(await adapter.getIssue("I_foreign"), null);

      // Mark #7 active in acme/app -> second sync preserves #7 and still rejects foreign repo
      runtime.claimStep({ scope: "acme/app", cardId: "I_issue7", mode: "build" });
      await adapter.sync();
      assert.ok(await adapter.getIssue("I_issue7"));
      assert.equal(await adapter.getIssue("I_foreign"), null);

      // Dependency HTTP 403 -> fail CLOSED and persisted into SQLite
      const verified = await adapter.verifyDependencies("I_issue7");
      assert.equal(verified?.dependencyStatus, "unknown");
      assert.equal(runtime.loadSnapshot("acme/app")[0]?.dependencyStatus, "unknown");
    } finally {
      runtime.close();
    }
  });

  it("pauses GraphQL sync cleanly until reset when GitHub reports rate limit exceeded", async () => {
    resetGitHubRateLimitBreaker();
    const runtime = new RuntimeStore(":memory:");
    let calls = 0;
    const futureResetEpoch = Math.floor((Date.now() + 15 * 60_000) / 1000);

    const fakeFetch: typeof fetch = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded for user ID 123." }],
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-reset": String(futureResetEpoch),
          },
        },
      );
    };

    try {
      const adapter = new GitHubTrackerAdapter({
        owner: "acme",
        repo: "app",
        token: "gho_test",
        runtimeStore: runtime,
        fetchImpl: fakeFetch,
      });

      const first = await adapter.sync();
      assert.equal(calls, 1);
      assert.match(first.health.lastError ?? "", /auto-sync paused until/i);

      // Second sync while paused MUST NOT hit the network again!
      const second = await adapter.sync();
      assert.equal(calls, 1);
      assert.match(second.health.lastError ?? "", /auto-sync paused until/i);
    } finally {
      resetGitHubRateLimitBreaker();
      runtime.close();
    }
  });

  it("marks draft PRs ready via markPullRequestReadyForReview and detects isDraft changes in sync digest", async () => {
    resetGitHubRateLimitBreaker();
    const runtime = new RuntimeStore(":memory:");
    let isDraftRemote = true;
    let sawMarkReadyMutation = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (url.endsWith("/graphql") && bodyStr.includes("markPullRequestReadyForReview")) {
        sawMarkReadyMutation = true;
        isDraftRemote = false;
        return new Response(
          JSON.stringify({
            data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_draft_9", isDraft: false } } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/graphql") && bodyStr.includes("openIssues:")) {
        return new Response(
          JSON.stringify({
            data: {
              viewer: { login: "jason" },
              rateLimit: { remaining: 4990, resetAt: "2026-12-12T20:00:00Z" },
              repository: {
                id: "R_repo123",
                openIssues: {
                  nodes: [
                    {
                      id: "I_draft9",
                      number: 9,
                      title: "Draft toggle test",
                      body: "",
                      state: "OPEN",
                      url: "https://github.com/acme/app/issues/9",
                      author: { login: "jason" },
                      createdAt: "2026-12-10T00:00:00Z",
                      updatedAt: "2026-12-12T00:00:00Z",
                      repository: { nameWithOwner: "acme/app" },
                      labels: { nodes: [] },
                      assignees: { nodes: [] },
                      closedByPullRequestsReferences: {
                        nodes: [
                          {
                            id: "PR_draft_9",
                            number: 90,
                            url: "https://github.com/acme/app/pull/90",
                            title: "wip: draft",
                            state: "OPEN",
                            isDraft: isDraftRemote,
                            author: { login: "jason" },
                            headRefName: "wip/9",
                            headRefOid: "abc",
                            repository: { nameWithOwner: "acme/app" },
                            reviewDecision: null,
                            mergeable: "MERGEABLE",
                            commits: { nodes: [] },
                          },
                        ],
                      },
                      timelineItems: { nodes: [] },
                    },
                  ],
                },
                closedIssues: { nodes: [] },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    try {
      const adapter = new GitHubTrackerAdapter({
        owner: "acme",
        repo: "app",
        token: "gho_test",
        runtimeStore: runtime,
        fetchImpl: fakeFetch,
      });

      await adapter.sync();
      assert.equal((await adapter.getIssue("I_draft9"))?.pullRequests[0]?.isDraft, true);

      // Remote flip draft -> ready (without updatedAt change) MUST register changed = true in digest!
      isDraftRemote = false;
      const flipped = await adapter.sync();
      assert.equal(flipped.changed, true);
      assert.equal((await adapter.getIssue("I_draft9"))?.pullRequests[0]?.isDraft, false);

      // Flip back to draft and test markPullRequestReady mutation
      isDraftRemote = true;
      await adapter.sync();
      const updated = await adapter.markPullRequestReady("I_draft9", "PR_draft_9");
      assert.equal(sawMarkReadyMutation, true);
      assert.equal(updated.pullRequests[0]?.isDraft, false);
    } finally {
      resetGitHubRateLimitBreaker();
      runtime.close();
    }
  });
});

describe("GitHubTrackerAdapter issue window", () => {
  it("reports how many open issues exist so the board can say it is only showing the most recent ones", async () => {
    resetGitHubRateLimitBreaker();
    const runtime = new RuntimeStore(":memory:");
    const fakeFetch: typeof fetch = async (input, init) => {
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      if (String(input).endsWith("/graphql") && bodyStr.includes("openIssues:")) {
        assert.match(bodyStr, /totalCount/);
        return new Response(
          JSON.stringify({
            data: {
              viewer: { login: "me" },
              rateLimit: { remaining: 4000, resetAt: "2026-12-13T00:00:00Z" },
              repository: { id: "R_1", openIssues: { totalCount: 137, nodes: [] }, closedIssues: { nodes: [] } },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };
    try {
      const adapter = new GitHubTrackerAdapter({
        owner: "acme",
        repo: "big",
        token: "gho_test",
        runtimeStore: runtime,
        fetchImpl: fakeFetch,
      });
      const outcome = await adapter.sync();
      assert.equal(outcome.health.openIssuesTotal, 137);
      assert.equal(outcome.health.openIssuesWindow, 50);
      // The issues themselves did not change (e.g. right after a restart), but the board still
      // has to redraw to show the new total; an unchanged total is not a change.
      assert.equal(outcome.changed, true);
      assert.equal((await adapter.sync()).changed, false);
    } finally {
      runtime.close();
    }
  });
});
