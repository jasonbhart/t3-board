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
