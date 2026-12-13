import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TrackerIssue } from "../src/domain/types.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";

const SCOPE = "acme/app";

function issue(number: number): TrackerIssue {
  return {
    id: `I_${number}`,
    repoNodeId: "R_1",
    number,
    key: `#${number}`,
    tracker: "github",
    scope: SCOPE,
    url: null,
    title: `Issue ${number}`,
    body: "",
    state: "open",
    labels: [],
    assignees: [],
    projectStatus: null,
    parentKey: null,
    subIssueProgress: null,
    dependencyStatus: "verified",
    dependenciesCheckedAt: null,
    dependencies: [],
    pullRequests: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("RuntimeStore snapshot pinning", () => {
  it("keeps an idle card parked in a custom column when it falls out of the fetched sync window", () => {
    const store = new RuntimeStore(":memory:");
    try {
      store.saveSnapshot(SCOPE, [issue(1), issue(2)], {});
      const lane = store.createCustomLane(SCOPE, { label: "Waiting on Client", onDrop: "park" });
      store.setCardPlacement(SCOPE, "I_1", lane.id);

      // Next sync's top-N window no longer contains #1 (older, not recently updated).
      store.saveSnapshot(SCOPE, [issue(2)], { preserveIds: new Set(store.listActiveCardIds(SCOPE)) });

      assert.deepEqual(store.loadSnapshot(SCOPE).map((i) => i.key).sort(), ["#1", "#2"]);
    } finally {
      store.close();
    }
  });
});
