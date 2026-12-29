import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { completedChecks, historicalContext } from "./evidence.mjs";
import { reviewPrompt, repairFormat } from "./format.mjs";
import { progress } from "../backtest/progress.mjs";

const then = "2026-11-26T17:56:39Z",
  cutoff = "2026-11-26T18:08:50Z",
  later = "2026-11-26T18:09:16Z";
test("CI metadata excludes a different SHA, unfinished or future jobs, check output and Pi itself", () => {
  const run = { name: "typecheck", head_sha: "sha", completed_at: then, conclusion: "success", output: "omitted" };
  const checks = [
    run,
    ...[
      { head_sha: "other" },
      { completed_at: later },
      { completed_at: null },
      { conclusion: null },
      { name: "pi-review" },
    ].map((change) => ({ ...run, ...change })),
  ];
  assert.deepEqual(completedChecks(checks, "sha", cutoff), [
    { name: "typecheck", completed_at: then, conclusion: "success" },
  ]);
});

test("historical description and comments are as of the snapshot, not the final PR", () => {
  const fixture = {
    descriptions: [
      { at: later, body: "future edit" },
      { at: then, body: "original" },
    ],
  };
  const old = { body: "old", created_at: then };
  const round = { at: cutoff, comments: [old, { ...old, updated_at: later }, { created_at: later }] };
  assert.deepEqual(historicalContext(fixture, round, "sha"), {
    body: "original",
    description_at: then,
    comments: [old],
    checks: [],
  });
  assert.equal(historicalContext(fixture, {}, "sha").body, undefined);
  assert.equal(historicalContext(fixture, { at: later }, "sha").body, "future edit");
});

test("format recovery is bounded, never changes the verdict or manufactures resolution evidence", async () => {
  assert.match(reviewPrompt("Review now"), /Review now[\s\S]*VERDICT: request-changes[\s\S]*"evidence"/);
  const original = "VERDICT: request-changes\n1. x.js:1: Empty rows are counted. Consequence: other";
  const fixed =
    'VERDICT: request-changes\n{"fixed":[],"findings":[{"path":"x.js","conditions":[],"consequence":"other"}]}';
  let calls = 0;
  assert.equal(
    await repairFormat(original, async (p) => {
      calls++;
      assert.match(p, /Reformat/);
      return fixed;
    }),
    fixed
  );
  assert.equal(calls, 1);
  assert.equal(await repairFormat(original, async () => 'VERDICT: approve\n{"fixed":[],"findings":[]}'), original);
  assert.equal(await repairFormat(original, async () => "not a review"), original);
  const invented = fixed.replace("[],\"consequence", '[{"kind":"failure","what":"An outage."}],"consequence');
  assert.equal(await repairFormat(original, async () => invented), original);
  const approval = "VERDICT: approve\nfixed number 1";
  assert.equal(
    await repairFormat(
      approval,
      async () => 'VERDICT: approve\n{"fixed":[{"id":1,"path":"x.js","evidence":"invented"}],"findings":[]}'
    ),
    approval
  );
  for (const value of ["no verdict", fixed, 'VERDICT: approve\n{"fixed":[1]}', "VERDICT: approve"]) {
    assert.equal(
      await repairFormat(value, async () => {
        throw Error("unexpected attempt");
      }),
      value
    );
  }
});

test("format repair accepts escaped strings and wrapped evidence, never a changed claim", async () => {
  const path = 'src/"count".js';
  const evidence = 'The `count` guard now excludes "empty" entries.';
  const repaired = "VERDICT: approve\n" + JSON.stringify({ findings: [], fixed: [{ id: 1, path, line: 4, evidence }] });
  const original = repaired.replace("now excludes", "now\r\n  excludes");
  assert.equal(await repairFormat(original, async () => repaired), repaired);
  const plain = repaired.replace("`count`", "count");
  assert.equal(await repairFormat(original, async () => plain), plain);
  for (const change of [repaired.replace("excludes", "includes"), repaired.replace("src/", "lib/")]) {
    assert.equal(await repairFormat(original, async () => change), original);
  }
});

test("private checkpoint survives interruption; changed inputs and accidental overwrite rejected", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "replay-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "replay.json");
  const inputs = { heads: ["a", "b"], cap: 3, mode: "live" };
  const first = progress({ checkpoint: file }, inputs);
  first.rows.push({ head: "a", open: 1 });
  first.reviews.push({ id: 1, body: "old review" });
  first.save();
  first.rows.push({ head: "b" });
  const resumed = progress({ resume: file }, inputs);
  assert.deepEqual(resumed.rows, [{ head: "a", open: 1 }]);
  assert.deepEqual(resumed.reviews, first.reviews);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.throws(() => progress({ resume: file }, { ...inputs, cap: 2 }), /does not match/);
  assert.throws(() => progress({ checkpoint: file }, inputs), /EEXIST/);
});
