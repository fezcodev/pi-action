import test from "node:test";
import assert from "node:assert/strict";
import {
  assess,
  checkpoint,
  prepareHistory,
  priorFindings,
  publication,
  scope,
} from "./lifecycle.mjs";
import { postWithRecovery } from "./post.mjs";

const bot = "pi[bot]";
const pr = { base: "main", base_sha: "b".repeat(40), head_sha: "a".repeat(40) };
const one = {
  key: "cache",
  title: "Cache",
  cause: "New call.",
  impact: "Old value.",
  fix: "Clear it.",
  path: "a b.js",
  line: 3,
  steps: "Every import.",
  conditions: [],
  consequence: "other",
};
const two = { ...one, key: "count", title: "Count", line: 5 };
const files = [{ filename: one.path }];
const result = (findings = [], fixed = [], step) =>
  `VERDICT: ${findings.length ? "request-changes" : "approve"}\n${JSON.stringify({
    findings,
    fixed: fixed.map((id) => ({
      id,
      path: one.path,
      line: 3,
      evidence: "The new guard returns before reading the stale entry.",
    })),
    step,
  })}`;
const review = {
  id: 7,
  author: bot,
  author_type: "Bot",
  submitted_at: "2026-01-01T01:00:00Z",
  state: "CHANGES_REQUESTED",
};
const comment = {
  id: 9,
  author: "owner",
  author_type: "User",
  created_at: "2026-01-01T01:00:01Z",
  updated_at: "2026-01-01T01:00:01Z",
  body: "@pi dismiss 1 — unrelated to this change",
};
const initial = { round: 1, round_cap: 3, next: 1, open: [], dismissed: [] };
const plan = (history, answer, extra) =>
  publication({ pr, history, repo: "org/project", files, result: answer, mode: "verdict", ...extra });
const first = plan(initial, result([one, two]));
const previous = checkpoint([{ ...review, body: first.body }], bot);
const history = (prior = previous, comments = [], snapshot = pr) =>
  prepareHistory(
    { ...initial },
    snapshot,
    prior,
    priorFindings(prior, comments, () => true),
    bot
  );

test("single numbered review, stable numbers after dismissal, one-line clean approval", () => {
  assert.match(first.visible, /2 issues need attention/);
  assert.match(first.visible, /a%20b.js#L3/);
  assert.doesNotMatch(first.visible, /@pi/);
  const next = history(previous, [comment]);
  assert.deepEqual(
    next.open.map((f) => f.id),
    [2]
  );
  assert.equal(next.dismissed[0].by, "owner");
  const remaining = plan(next, result(next.open));
  assert.match(remaining.visible, /2\. Count/);
  assert.doesNotMatch(remaining.visible, /Cache/);
  assert.equal(remaining.reuse, false);
  const after = checkpoint([{ ...review, body: remaining.body }], bot);
  assert.equal(history(after).dismissed[0].comment, 9);
  assert.throws(() => plan(history(after), result([one], [2])), /dismissed/);
  assert.equal(plan(history(after), result([], [2])).visible, "✅ No blocking issues.");
});

test("changed triggers retire the old dismissal number, not neighboring findings", () => {
  const changed = { ...previous.open[0], change: "Only stale entries now trigger the failure." };
  const next = plan(history(), result([changed, previous.open[1]]));
  assert.deepEqual(
    next.state.open.map((f) => f.id),
    [2, 3]
  );
  assert.equal(next.reuse, false);
  const stored = checkpoint([{ ...review, body: next.body }], bot);
  assert.deepEqual(history(stored, [comment]).accepted, []);
  assert.deepEqual(
    history(stored, [{ ...comment, body: "@pi dismiss 3 intentional" }]).open.map((f) => f.id),
    [2]
  );
  assert.equal(plan(history(stored), result(stored.open)).reuse, true);
});

test("only authorized human comments that name an open finding with a reason settle it", () => {
  const ids = (body, change) => history(previous, [{ ...comment, body, ...change }]).open.map((f) => f.id);
  for (const body of ["@pi dismiss 1", "> @pi dismiss all skip", "@pi dismiss all —", "@pi dismiss 1, 2", "@pi dismiss 3 stale", "@pi agent declines 1: no"])
    assert.deepEqual(ids(body), [1, 2], body);
  assert.deepEqual(ids(" \n @PI\tDISMISS 2 reason  \n"), [1]);
  assert.deepEqual(ids("@pi dismiss 1, 2 Already tracked"), []);
  assert.deepEqual(ids("@pi dismiss 2 404 is the expected answer"), [1]);
  assert.deepEqual(ids("@pi dismiss all Already tracked"), []);
  assert.deepEqual(ids("@pi dismiss all Already tracked", { created_at: review.submitted_at }), [1, 2], "he had not seen that review");
  assert.deepEqual(ids(comment.body, { author_type: "Bot" }), [1, 2]);
  assert.equal(priorFindings(previous, [comment], () => false).open.length, 2);
  assert.equal(history({ ...previous, event: "DISMISSED" }).open.length, 0);
});

test("a finding that an agent left alone in plain words is settled for good, also when the last review did not see the comment", () => {
  const early = { created_at: "2025-01-01T00:00:00Z" };
  const says = (body) => ({ ...comment, ...early, body });
  const open = (body) => history(previous, [says(body)]).open.map((f) => f.id);
  const left = "Left finding 2 as it is: it only happens if two reviews start in the same second. (Written by the agent.)";
  assert.deepEqual(open(left), [1]);
  assert.deepEqual(open(`Fixed the first.\n\n- **Left finding #2 as it is:** rare.`), [1]);
  assert.deepEqual(open("Left finding 1 as it is: not true.\nLeft finding 2 as it is: rare."), []);
  assert.deepEqual(open("Left findings 1 and 2 as they are: not from this change."), []);
  for (const body of [`> ${left}`, "Left finding 2 as it is:", "Left finding 2 as it is", "I left finding 2 as it is: rare.", "Left finding 9 as it is: rare."]) assert.deepEqual(open(body), [1, 2], body);
  const next = plan(history(previous, [says(left)]), result([previous.open[0]]));
  assert.doesNotMatch(next.visible, /Count|dismiss|Left finding/);
  const after = history(checkpoint([{ ...review, body: next.body }], bot), [says(left)]);
  assert.throws(() => plan(after, result([previous.open[0], two])), /dismissed/);
  const approved = plan(after, result([], [1]));
  assert.deepEqual([approved.event, approved.visible], ["APPROVE", "✅ No blocking issues."]);
});

test("only a same-head fallback comment is eligible for fallback reuse", () => {
  for (const mode of ["comment", "verdict"]) {
    const body = plan(initial, result(), { mode }).body;
    const prior = checkpoint([{ ...review, state: "COMMENTED", body }], bot);
    const retry = plan(history(prior), result());
    assert.equal(retry.reuse, false);
    assert.equal(retry.reuseFallback, mode === "verdict");
    const pushed = { ...pr, head_sha: "c".repeat(40) };
    assert.equal(plan(history(prior), result(), { pr: pushed }).reuseFallback, false);
  }
});

test("missing, repeated, invented, mismatched and unrelated findings cannot pass validation", () => {
  for (const answer of [
    "VERDICT: approve",
    'VERDICT: approve\n{"fixed":[1,2],"findings":[]}',
    'VERDICT: approve\n{"fixed":[{"id":1,"path":"a b.js","line":1,"evidence":"fixed"},{"id":2,"path":"a b.js","line":5,"evidence":"fixed"}],"findings":[]}',
    result([], [1, 1]),
    result([], [1, 3]),
    result([one], [1, 2]),
    result([{ ...one, id: 2 }], [1]),
    result([{ ...one, path: "other.js", key: "other" }], [1, 2]),
    result([{ ...one, cause: "" }], [1, 2]),
    result([], [1, 2]).replace("approve", "request-changes"),
  ]) {
    assert.throws(() => assess(answer, history(), files));
  }
  const reintroduced = plan(history(), result([{ ...one, key: "new-regression" }], [1, 2]));
  assert.equal(reintroduced.state.open[0].id, 3);
});

test("unchanged blockers refresh in place; one escalation; a new head needs new approval", () => {
  const pushed = { ...pr, head_sha: "c".repeat(40) };
  const second = history(previous, [], pushed);
  const unchanged = plan(second, result(second.open), { pr: pushed });
  assert.equal(unchanged.reuse, true);
  const moved = [{ ...second.open[0], line: 100, title: "Reworded" }, second.open[1]];
  const shifted = plan(second, result(moved.reverse()), { pr: pushed });
  assert.equal(shifted.reuse, true);
  assert.ok(shifted.body.includes(`/blob/${pushed.head_sha}/a%20b.js#L100`));
  assert.equal(shifted.state.open[0].line, 100);
  assert.equal(
    plan(second, result([{ ...second.open[0], change: "Also occurs when the path is missing." }, second.open[1]]))
      .reuse,
    false
  );
  assert.ok(unchanged.body.includes(`/blob/${pushed.head_sha}/a%20b.js#L3`));
  const stored = checkpoint([{ ...review, body: unchanged.body }], bot);
  assert.equal(stored.head, pushed.head_sha);
  assert.equal(stored.round, 2);
  assert.equal(history(stored, [], pushed).round, 2);
  const later = { ...second, past_cap: true, round: 4 };
  const escalation = plan(later, result(later.open, [], "Rethink the cache."));
  assert.equal(escalation.reuse, false);
  const after = checkpoint([{ ...review, body: escalation.body }], bot);
  assert.equal(plan(history(after), result(after.open, [], "Rephrased.")).reuse, true);
  const approved = checkpoint([{ ...review, state: "APPROVED", body: plan(initial, result()).body }], bot);
  assert.equal(plan(history(approved), result(), { pr: pushed }).reuse, false);
});

test("a partial review keeps the state but covers nothing; other identities never become checkpoints; changed target forces full scope", () => {
  const partial = plan(initial, result(), { partial: true });
  assert.equal(partial.event, "COMMENT");
  const state = checkpoint([{ ...review, body: partial.body }], bot);
  assert.equal(history(state, [], { ...pr, head_sha: "d".repeat(40) }).last_reviewed_sha, null);
  const old = partial.body.replace(/<!-- pi-review-v1:.*/, "");
  assert.equal(checkpoint([{ ...review, body: old }], bot), null);
  const interrupted = checkpoint(
    [
      { ...review, body: first.body },
      { ...review, id: 8, body: old },
    ],
    bot
  );
  assert.equal(interrupted.head, pr.head_sha);
  assert.equal(plan(history(interrupted), result(interrupted.open)).reuse, false);
  assert.equal(checkpoint([{ ...review, body: first.body, author: "someone[bot]" }], bot), null);
  const target = { ...pr, head_sha: "d".repeat(40), base: "other" };
  assert.equal(history(previous, [], target).last_reviewed_sha, null);
  assert.equal(scope(history()), "full");
  assert.equal(scope({ since_last_review: "diff", past_cap: true }), "verification");
  assert.equal(scope({ since_last_review: "diff" }), "incremental");
});

const pushed = { ...pr, head_sha: "c".repeat(40) };
const rare = { ...one, key: "rare", conditions: [{ kind: "timing", what: "Two sessions write at the same moment." }] };
const store = (answer) => checkpoint([{ ...review, state: answer.event === "APPROVE" ? "APPROVED" : review.state, body: answer.body }], bot);

test("only ordinary use, or a serious loss by one kind of bad luck, blocks", () => {
  const outage = { kind: "failure", what: "An outage." };
  assert.equal(plan(initial, result([rare])).verdict, "approve");
  assert.equal(plan(initial, result([{ ...rare, consequence: "data-loss" }])).verdict, "request-changes");
  assert.equal(plan(initial, result([{ ...rare, conditions: [...rare.conditions, outage] }])).verdict, "approve");
  const verdict = (change) => plan(history(previous, [], pushed), result([{ ...rare, ...change }], [1, 2]), { pr: pushed }).verdict;
  assert.equal(verdict({}), "approve");
  assert.equal(verdict({ conditions: [] }), "request-changes");
  for (const consequence of ["data-loss", "security", "wrong-action"]) {
    assert.equal(verdict({ consequence }), "request-changes");
    const split = [...rare.conditions, { kind: "timing", what: "The second one is slower." }];
    assert.equal(verdict({ consequence, conditions: split }), "request-changes");
    assert.equal(verdict({ consequence, conditions: [...split, outage] }), "approve");
  }
  for (const change of [{ consequence: "critical" }, { conditions: undefined }, { conditions: ["Bad luck."] }, { conditions: [{ kind: "timing" }] }, { steps: "" }])
    assert.throws(() => verdict(change));
});

test("a rare blocker of an older version stops blocking; later wording cannot move a finding across the bar", () => {
  const prior = store(plan(initial, result([one, { ...rare, conditions: [] }])));
  prior.open[1].conditions = rare.conditions;
  const next = history(prior, [], pushed);
  const [ordinary, unlikely] = next.open;
  // Running the review again is enough, also without a push.
  assert.deepEqual(plan(history(prior), result(prior.open)).state.open.map((f) => f.id), [1]);
  assert.equal(plan(history(prior), result([unlikely], [1])).event, "APPROVE");
  const relabeled = [
    { ...ordinary, conditions: rare.conditions },
    { ...unlikely, conditions: [], consequence: "data-loss" },
  ];
  const second = plan(next, result(relabeled), { pr: pushed });
  assert.deepEqual(second.state.open.map((f) => f.id), [1]);
  assert.deepEqual(second.deferred.map((f) => [f.id, f.key]), [[2, "rare"]]);
  assert.doesNotMatch(second.visible, /same moment|2\. Cache/);
  const third = plan(history(store(second), [], pr), result([{ ...rare, conditions: [] }], [1]));
  assert.equal(third.visible, "✅ No blocking issues.");
  assert.equal(third.state.deferred.length, 1);
});

test("a blocker without recorded facts takes them from the current answer", () => {
  const legacy = structuredClone(previous);
  for (const f of legacy.open) delete f.conditions;
  const [first, second] = history(legacy, [], pushed).open;
  const answer = result([{ ...first, conditions: [] }, { ...second, conditions: rare.conditions }]);
  assert.deepEqual(plan(history(legacy, [], pushed), answer, { pr: pushed }).state.open.map((f) => f.id), [1]);
});

test("a second blocker in a file, or one in code added after a block, asks for removal first", () => {
  const all = [...files, { filename: "lock.js" }];
  const delta = "diff --git a/lock.js b/lock.js\n--- a/lock.js\n+++ b/lock.js\n@@ -1,2 +1,3 @@\n keep\n-old\n+++ b/fake\n+new\n";
  const at = (path, line, extra) =>
    plan(history(previous, [], pushed), result([{ ...one, key: "next", path, line }], [1, 2]), {
      pr: pushed, files: all, delta, ...extra,
    });
  assert.doesNotMatch(first.visible, /remove or simplify it/);
  assert.match(at("a b.js", 90).visible, /remove or simplify it/);
  assert.match(at("lock.js", 3).visible, /remove or simplify it/);
  assert.doesNotMatch(at("lock.js", 1).visible, /remove or simplify it/);
  const again = at("lock.js", 3);
  const kept = plan(history(store(again), [], pr), result(again.state.open), { files: all });
  assert.match(kept.visible, /remove or simplify it/);
});

test("growth of product code since the first review stops a blocked PR, not an approved one", () => {
  const sized = (additions) => [
    { filename: one.path, additions: additions - 3 },
    { filename: "src/file-lock.ts", additions: 1 },
    { filename: "skills/x/SKILL.md", additions: 2 },
    ...["test/x.js", "src/x.test.ts", "docs/a.md", "README.md", "package-lock.json", "AppTests/B.swift"].map((filename) => ({
      filename,
      additions: 5000,
    })),
  ];
  const prior = store(plan(initial, result([one]), { files: sized(7) }));
  const next = (additions, findings, fixed, snapshot = pushed) =>
    plan(history(prior, [], snapshot), result(findings, fixed), { pr: snapshot, files: sized(additions) });
  const open = prior.open;
  assert.match(next(57, open).visible, /Stop before you fix anything.* 7 lines .* 57 now/);
  assert.equal(next(57, open).reuse, false);
  assert.equal(next(56, open).reuse, true);
  assert.doesNotMatch(next(56, open).visible, /Stop/);
  assert.equal(next(500, [], [1]).visible, "✅ No blocking issues.");
  assert.doesNotMatch(next(500, open, [], { ...pushed, base: "other" }).visible, /Stop/);
});

test("PUT recovery matches the retained ID on its original commit and stops on intervening edits", async () => {
  const prior = { ...review, commit_id: pr.head_sha, body: first.body };
  const updated = { ...prior, body: "updated" };
  let attempts = 0;
  const args = {
    prior, bot, event: first.event, headSha: "c".repeat(40), body: updated.body,
    wait: async () => {},
    checkSnapshot: () => {},
    list: () => [updated],
    post: () => { attempts++; throw Error("HTTP 502"); },
  };
  assert.equal(await postWithRecovery(args), updated);
  assert.equal(attempts, 1);
  await assert.rejects(postWithRecovery({ ...args, list: () => [{ ...updated, id: 42 }] }), /changed/);
  await assert.rejects(postWithRecovery({ ...args, list: () => [{ ...prior, body: "edited" }] }), /changed/);
  assert.equal(attempts, 3);
  const recovered = await postWithRecovery({
    ...args,
    list: () => [prior],
    post: () => {
      if (++attempts === 4) throw Error("connection reset");
      return { ...updated, node_id: "retained" };
    },
  });
  assert.equal(recovered.node_id, "retained");
  assert.equal(attempts, 5);
});

test("ambiguous write is recovered by exact head, identity, event and body; permanent errors never retry", async () => {
  let calls = 0;
  const landed = { ...review, body: first.body, commit_id: pr.head_sha };
  const args = {
    bot,
    headSha: pr.head_sha,
    event: first.event,
    body: first.body,
    wait: async () => {},
    checkSnapshot: () => {},
    list: () => [landed],
    post: () => {
      calls++;
      throw Error("unexpected end of JSON input");
    },
  };
  assert.equal(await postWithRecovery(args), landed);
  assert.equal(calls, 1);
  await assert.rejects(postWithRecovery({ ...args, list: () => [{ ...landed, commit_id: "other" }] }), /unexpected/);
  assert.equal(calls, 4);
  await assert.rejects(
    postWithRecovery({
      ...args,
      post: () => {
        throw Error("HTTP 403");
      },
    }),
    /403/
  );
  await assert.rejects(
    postWithRecovery({
      ...args,
      list: () => [],
      checkSnapshot: () => {
        throw Error("stale");
      },
    }),
    /stale/
  );
});
