import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

// The UI is one file with no bundler (C6): pull named functions out of it and run them in isolation.
const HTML = readFileSync(new URL("../src/server/ui/index.html", import.meta.url), "utf8");

function grab(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  let i = HTML.indexOf("{", start);
  for (let depth = 0; i < HTML.length; i++) {
    if (HTML[i] === "{") depth++;
    else if (HTML[i] === "}" && --depth === 0) break;
  }
  return HTML.slice(start, i + 1);
}

const text = (html: string | null): string => (html ?? "").replace(/<[^>]+>/g, "");

describe("stageBadgeHtml (spec §3.2 badge table)", () => {
  const badge = new Function(`${grab("escapeHtml")}\n${grab("stageBadgeHtml")}\nreturn stageBadgeHtml;`)() as (
    card: unknown,
  ) => string | null;
  const card = (kind: string, state: string, rev: number, status: string) => ({
    stage: { kind, state, latestRevision: rev },
    execution: { status },
  });

  it("shows a working or asking agent ahead of an approved or stale artifact (AG5)", () => {
    assert.equal(text(badge(card("design", "approved", 1, "running"))), "Designing…");
    assert.equal(text(badge(card("design", "approved", 1, "starting"))), "Designing…");
    assert.equal(text(badge(card("design", "approved", 1, "needs_you"))), "? Agent asked");
    assert.equal(text(badge(card("plan", "stale", 3, "running"))), "Planning…");
    assert.equal(text(badge(card("plan", "stale", 3, "needs_you"))), "? Agent asked");
  });

  it("keeps approved and stale ahead of ready and draft", () => {
    assert.equal(text(badge(card("design", "approved", 2, "plan_ready"))), "✓ Spec v2");
    assert.equal(text(badge(card("plan", "stale", 3, "plan_ready"))), "⚠ Plan v3 stale");
    assert.equal(text(badge(card("design", "approved", 2, "idle"))), "✓ Spec v2");
    assert.equal(text(badge(card("design", "unviewed", 2, "plan_ready"))), "Spec v2 ready");
    assert.equal(text(badge(card("design", "viewed", 2, "idle"))), "Spec v2 draft");
  });
});

describe("moveMenuTarget (the m key)", () => {
  const make = (focusedCardId: string | null, doc: unknown) =>
    new Function("document", "CSS", "focusedCardId", `${grab("moveMenuTarget")}\nreturn moveMenuTarget;`)(
      doc,
      { escape: (s: string) => s },
      focusedCardId,
    ) as (active: unknown) => unknown;

  it("falls back to the j/k-focused card when the page body has focus, as Enter does (AG6)", () => {
    const row = { id: "row-7" };
    const body = { matches: () => false };
    const doc = {
      body,
      querySelector: (sel: string) => (sel === '#mainPane [data-card-id="I_7"]' ? row : null),
    };
    assert.equal(make("I_7", doc)(body), row);
    assert.equal(make(null, doc)(body), null);
    const cardEl = { matches: (sel: string) => sel === "#mainPane [data-card-id]" };
    assert.equal(make("I_7", doc)(cardEl), cardEl);
    const button = { matches: () => false };
    assert.equal(make("I_7", doc)(button), null, "a focused button keeps its own keys");
  });
});

describe("focusReplyInput (the card-face Reply button)", () => {
  const run = (ids: readonly string[]) => {
    const focused: string[] = [];
    const doc = {
      getElementById: (id: string) => (ids.includes(id) ? { focus: () => focused.push(id) } : null),
    };
    new Function("document", `${grab("focusReplyInput")}\nreturn focusReplyInput;`)(doc)();
    return focused;
  };

  it("focuses the review drawer's answer box for a stage card, else today's reply input (AG11)", () => {
    assert.deepEqual(run(["drawerReplyInput"]), ["drawerReplyInput"]);
    assert.deepEqual(run(["replyInput"]), ["replyInput"]);
    assert.deepEqual(run([]), []);
  });
});

describe("board lifecycle dates", () => {
  const helpers = [
    "startOfLocalTodayMs",
    "cardCompletedAtMs",
    "matchesDoneFilter",
    "todayPrActivity",
    "doneGroup",
    "cardActivityMs",
    "sortLaneCards",
    "relativeTime",
    "escapeHtml",
    "prActivityHtml",
  ]
    .map(grab)
    .join("\n");
  const ui = (filter: string) =>
    new Function("doneFilter", helpers + "\nreturn { doneGroup, sortLaneCards, prActivityHtml };")(filter);
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(midnight.getTime() - 1).toISOString();
  const today = midnight.toISOString();
  const old = new Date(now.getTime() - 40 * 86400000).toISOString();
  const done = { lane: "done", updatedAt: today, createdAt: old, closedAt: today, pullRequests: [] };
  const pr = { id: "PR1", state: "merged", isClosingPr: true, mergedAt: yesterday };

  it("uses the later of a closing merge and issue closure, never an unrelated edit", () => {
    const closed = { ...done, pullRequests: [pr] };
    const merged = { ...done, closedAt: old, pullRequests: [{ ...pr, mergedAt: today }] };
    const edited = { ...done, closedAt: yesterday };
    const undated = { ...done, closedAt: null };
    const cards = [closed, merged, edited, undated];
    assert.deepEqual(ui("today").doneGroup(cards).items, [closed, merged]);
    assert.equal(ui("all").doneGroup(cards).items.length, 4);
    const twoWeeks = { ...done, closedAt: new Date(now.getTime() - 14 * 86400000).toISOString() };
    assert.deepEqual(ui("7d").doneGroup([twoWeeks]).items, []);
    assert.deepEqual(ui("30d").doneGroup([twoWeeks]).items, [twoWeeks]);
  });

  it("lists today's PRs once across open and closed issues using only PR timestamps", () => {
    const merged = {
      ...pr,
      title: "<fix>",
      url: "https://github.com/demo/repo/pull/1",
      repository: "demo/repo",
      number: 1,
      mergedAt: today,
      isClosingPr: false,
    };
    const open = { ...done, lane: "queue", key: "#1230", pullRequests: [merged] };
    const closed = {
      ...done,
      key: "#12",
      pullRequests: [
        merged,
        { id: "PR2", state: "closed", closedAt: today },
        { id: "PR3", state: "closed" },
        { ...pr, id: "PR4" },
      ],
    };
    const view = ui("prs_today");
    const group = view.doneGroup([open, closed]);
    assert.equal(group.countLabel, "2");
    assert.deepEqual(group.items[0].keys, ["#1230", "#12"]);
    const html = view.prActivityHtml(group.items[0]);
    assert.match(html, /&lt;fix&gt;/);
    assert.doesNotMatch(html, /data-card-id|draggable/);
    assert.equal(ui("today").doneGroup([open]).items.length, 0);
  });

  it("orders by workflow PR and execution activity while preserving manual rank", () => {
    const review = {
      lane: "in_review",
      updatedAt: old,
      execution: { status: "idle" },
      pullRequests: [{ state: "open", relationship: "associated", updatedAt: today }],
    };
    const other = {
      ...review,
      updatedAt: today,
      pullRequests: [
        { state: "open", relationship: "closing", updatedAt: old },
        { state: "open", relationship: "reference", updatedAt: today },
      ],
    };
    const sort = ui("today").sortLaneCards;
    assert.deepEqual(sort("in_review", [other, review]), [review, other]);
    const pinned = { ...other, priorityRank: 1 };
    assert.deepEqual(sort("in_review", [review, pinned]), [pinned, review]);
    const running = {
      lane: "in_progress",
      updatedAt: old,
      execution: { status: "running", updatedAt: today },
      pullRequests: [],
    };
    const earlier = { ...running, updatedAt: today, execution: { status: "running", updatedAt: old } };
    assert.deepEqual(sort("in_progress", [earlier, running]), [running, earlier]);
  });
});
