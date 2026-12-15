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
    "prActivity",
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
    const open = { ...done, lane: "queue", key: "#1230", scope: merged.repository, pullRequests: [merged] };
    const closed = {
      ...done,
      key: "#12",
      scope: merged.repository,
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
    const board = view.prActivityHtml(group.items[0], "board");
    const now = view.prActivityHtml(group.items[0], "now");
    assert.match(board, /class="card-footer"/);
    assert.match(now, /class="row-actions"/);
    for (const html of [board, now]) {
      assert.match(html, /&lt;fix&gt;/);
      assert.match(html, /#1230, #12/);
      assert.match(html, /PR #1 · merged/);
      assert.match(text(html), /Open PR ↗ .*opens in a new tab/);
      assert.match(html, /data-activity-pr-id="PR1"/);
      assert.match(html, /draggable="false"/);
      assert.doesNotMatch(html, /data-card-id|<button/);
      assert.equal(html.match(/<a /g)?.length, 1);
    }
    assert.doesNotMatch(view.prActivityHtml(group.items[1], "board"), /PR undefined#/);
    const mixedCase = view.doneGroup([open, { ...open, scope: "DEMO/REPO" }]);
    assert.match(view.prActivityHtml(mixedCase.items[0], "now"), /PR #1 · merged/);
    const foreign = { ...open, scope: "other/project" };
    for (const cards of [[open, foreign], [foreign, open]]) {
      const mixed = view.doneGroup(cards);
      assert.equal(mixed.items.length, 1);
      assert.match(view.prActivityHtml(mixed.items[0], "board"), /demo\/repo#1/);
    }
    const todayGroup = ui("today").doneGroup([open, closed]);
    assert.equal(todayGroup.items.length, 2);
    assert.equal(todayGroup.items[0], closed);
    assert.equal(todayGroup.items[1].pr.id, merged.id);
    assert.equal(ui("today").doneGroup([open]).items[0].pr.id, merged.id);
  });

  it("counts a closing merge only under its issue even when another card mentions it", () => {
    const merge = { ...pr, mergedAt: today };
    const followUp = { lane: "queue", key: "#2", pullRequests: [{ ...merge, isClosingPr: false }] };
    const completed = { ...done, key: "#1", pullRequests: [merge] };
    for (const filter of ["today", "7d", "30d", "all"]) {
      const group = ui(filter).doneGroup([followUp, completed]);
      assert.deepEqual(group.items, [completed]);
      assert.equal(group.countLabel, "1");
    }
    assert.equal(ui("prs_today").doneGroup([followUp, completed]).items[0].pr.id, merge.id);
  });

  it("interleaves standalone merges with issues by date after manual priorities", () => {
    const daysAgo = (days: number) => new Date(now.getTime() - days * 86400000).toISOString();
    const open = {
      lane: "in_progress",
      key: "#3",
      pullRequests: [
        { ...pr, isClosingPr: false, mergedAt: daysAgo(2) },
        { ...pr, id: "PR2", isClosingPr: false, mergedAt: daysAgo(15) },
        { ...pr, id: "PR3", isClosingPr: false, mergedAt: old },
        { id: "PR4", state: "closed", closedAt: today },
      ],
    };
    const pinned = { ...done, priorityRank: 1, closedAt: daysAgo(6) };
    const cards = [open, pinned, { ...done, closedAt: daysAgo(4) }];
    const week = ui("7d").doneGroup(cards);
    assert.equal(week.countLabel, "3/5");
    assert.equal(week.items[0], pinned);
    assert.equal(week.items[1].pr.id, "PR1");
    assert.equal(week.items[2], cards[2]);
    assert.equal(ui("30d").doneGroup(cards).items.length, 4);
    assert.equal(ui("all").doneGroup(cards).items.length, 5);
    assert.equal(ui("today").doneGroup(cards).items.length, 0);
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

describe("Queue actions", () => {
  const actionsFor = new Function(
    "state",
    ["cardDisplayLane", "findLaneDef", "selectPrimaryOpenPr", "escapeHtml", "primaryActionHtml"].map(grab).join("\n") +
      "\nreturn primaryActionHtml;",
  );
  const actions = actionsFor({ lanes: [] });
  const card = { id: "I_1", lane: "queue", execution: { status: "idle" }, dependencies: [], pullRequests: [] };

  it("offers Design only for an eligible Queue card on a board with a Design stage", () => {
    const design = { id: "custom:spec", stageKind: "design" };
    const render = actionsFor({ lanes: [{ id: "custom:plan", stageKind: "plan" }, design] });
    const eligible = { ...card, drops: { [design.id]: { kind: "launch_stage", label: "Start designing" } } };
    assert.equal(text(actions(eligible, "board")), "Plan");
    assert.equal(text(render(eligible, "board")), "DesignPlan");
    assert.match(render(eligible, "board"), /data-action="design".*data-target-lane="custom:spec"/);
    assert.equal(text(render(eligible, "now")), "DesignPlanBuild");
    for (const kind of ["refused", "move", "review"]) {
      assert.equal(text(render({ ...card, drops: { [design.id]: { kind } } }, "board")), "Plan");
    }
  });

  it("keeps Plan on the Queue face and Build in the drawer, Now and custom columns", () => {
    assert.equal(text(actions(card, "board")), "Plan");
    assert.equal(text(actions(card, "detail")), "PlanBuild");
    assert.equal(text(actions(card, "now")), "PlanBuild");
    assert.equal(text(actions({ ...card, displayLane: "custom:park" }, "board")), "PlanBuild");
    const planned = { ...card, artifactCount: 1 };
    assert.equal(actions(planned, "board"), "");
    assert.match(actions(planned, "detail"), /data-action="build-drop"/);
    assert.match(actions({ ...card, dependencies: [{ met: false }] }, "detail"), /disabled/);
  });
});

describe("Board presentation", () => {
  it("names the actual stage in the fallback hint and preserves server consequences", () => {
    const hint = new Function("lane", `
      const isCustomLane = () => true, findLaneDef = () => lane;
      ${grab("cardDisplayLane")}
      ${grab("laneRunLabel")}
      ${grab("laneDropHint")}
      return laneDropHint;`);
    const card = { lane: "queue", execution: { status: "idle" } };
    for (const kind of ["design", "plan", "build"]) {
      const run = hint({ stageKind: kind === "build" ? null : kind, onDrop: kind === "build" ? "build" : "plan", label: "Custom" });
      assert.equal(run("target", card), `Drop to run ${kind} (Custom)`);
      assert.equal(run("target", { ...card, drops: { target: { kind: "review", label: "Review draft" } } }), "Review draft");
    }
  });

  it("widens Done filters in order without treating undated items as old", () => {
    const empty = new Function("doneFilter", `${grab("doneEmptyHintHtml")}\nreturn doneEmptyHintHtml;`);
    for (const [filter, next] of [["today", "7d"], ["7d", "30d"], ["30d", "all"]]) {
      const hint = empty(filter)(2);
      assert.match(hint, /2 hidden/);
      assert.ok(hint.includes(`data-set-done-filter="${next}"`));
    }
    assert.match(empty("prs_today")(0), /No linked PRs merged or closed today/);
    assert.doesNotMatch(empty("all")(0), /data-set-done-filter/);
  });

  it("moves real focus between issues and PR links and stops at the ends", () => {
    const focused: string[] = [];
    const row = (name: string, dataset: object) => ({ dataset, closest() { return this; }, focus: () => focused.push(name), scrollIntoView() {} });
    const issue = row("issue", { cardId: "i1" });
    const pr = row("pr", { activityPrId: "p1" });
    const body = {};
    const make = new Function("document", "focusedCardId", "focusedPrId", "navSelector", `${grab("navigateRows")}\nreturn navigateRows;`);
    const navigate = make({ body }, "i1", null, "row");
    navigate([issue, pr], body, 1);
    navigate([issue, pr], pr, 1);
    navigate([issue, pr], pr, -1);
    navigate([issue, pr], issue, -1);
    navigate([], body, 1);
    const last = row("last", { cardId: "i2" });
    make({ body }, null, "p1", "row")([issue, pr, last], body, 1);
    navigate([issue, pr, last], { closest: () => issue }, 1);
    navigate([issue, pr, last], { closest: () => null }, 1);
    assert.deepEqual(focused, ["pr", "pr", "issue", "issue", "last", "pr", "pr"]);
  });
});

describe("drawer refresh", () => {
  it("restores the selection on the replacement input only when the same drawer had focus", () => {
    const active = { id: "replyInput", selectionStart: 2, selectionEnd: 7, selectionDirection: "backward" };
    const save = new Function("document", "CSS", `${grab("saveDrawerFocus")}\nreturn saveDrawerFocus;`)(
      { activeElement: active },
      { escape: (id: string) => id },
    );
    const calls: unknown[] = [];
    const replacement = {
      focus: (opts: object) => calls.push(opts),
      setSelectionRange: (...args: unknown[]) => calls.push(args),
    };
    const pane = {
      contains: (el: unknown) => el === active,
      querySelector: (selector: string) => selector === "#replyInput" ? replacement : null,
    };
    save(pane, true)();
    save({ ...pane, contains: () => false }, false)();
    assert.deepEqual(calls, []);
    save(pane, false)();
    assert.deepEqual(calls, [{ preventScroll: true }, [2, 7, "backward"]]);
  });
});

describe("drawer agent summary", () => {
  const summary = new Function("renderMarkdown", `${grab("agentSummaryHtml")}\nreturn agentSummaryHtml;`)((s: string) => s);

  it("labels questions consistently even when the agent omitted its summary", () => {
    const question = summary({ status: "needs_you", summary: "Which map radius?" });
    assert.match(question, />Agent asks</);
    assert.match(question, /Which map radius\?/);
    assert.match(summary({ status: "needs_you" }), /Agent asks[\s\S]*waiting for your answer/);
  });

  it("keeps the progress label for ordinary updates and hides empty updates", () => {
    assert.match(summary({ status: "running", summary: "Building" }), /Latest Update[\s\S]*Building/);
    assert.equal(summary({ status: "running" }), "");
  });
});
