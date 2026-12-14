import assert from "node:assert/strict";
import test from "node:test";
import { claimsFor, classify, instruction, verifyClaim } from "./verify.mjs";

const claim = { path: "x.js", line: 7, title: "Late write", cause: "Deferred save", impact: "Loses changes", fix: "Order saves" };
const finding = { ...claim, id: 8, key: "late-write" };

test("blinds votes and source metadata; stable representatives don't depend on input order", () => {
  const a = { modelUsed: "secret-identity", verdict: "request-changes", open: [{ ...finding, line: 9 }] };
  const b = { open: [finding] };
  const items = claimsFor([a, b], { open: [] });
  assert.deepEqual(items, claimsFor([b, a], { open: [] }));
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].claim, claim);
  const prompt = instruction("/context", items[0].claim);
  assert.doesNotMatch(prompt, /secret-identity|request-changes|late-write|"id":|reviewer-[ab]/);
});

test("rechecks prior claims even without votes and keeps a changed trigger separate", () => {
  const history = { open: [finding] };
  assert.equal(claimsFor([{ open: [] }], history)[0].priorId, 8);
  const next = { ...finding, id: 9, change: "Only after close" };
  const claims = claimsFor([{ open: [next, { ...finding, title: "A new wording" }] }], history);
  assert.equal(claims.length, 2);
  assert.deepEqual(claims.find((x) => x.priorId === 8).claim, claim);
  assert.equal(claims.find((x) => !x.priorId).claim.change, next.change);
});

test("all five checks are necessary to block; advisory is not a fallback for unsupported claims", () => {
  const checks = { introduced: true, reachable: true, demonstrable: true, actionable: true, material: true };
  const result = (overrides) => classify(JSON.stringify({ ...checks, evidence: "x.js:7 loses changes when saves overlap.", ...overrides }));
  assert.equal(result().disposition, "block");
  for (const field of Object.keys(checks)) {
    assert.equal(result({ [field]: false }).disposition, field === "material" ? "advisory" : "discard");
    assert.throws(() => result({ [field]: "false" }));
    assert.throws(() => result({ [field]: undefined }));
  }
  assert.equal(result({ evidence: "x".repeat(1136) }).evidence.length, 1136);
  assert.throws(() => result({ evidence: "x".repeat(4097) }));
  assert.throws(() => result({ evidence: "" }));
  assert.throws(() => classify("VERDICT: approve"));
});

test("consequence policy decides severity without asking for a vote", () => {
  const prompt = instruction("/context", claim, true);
  assert.doesNotMatch(prompt, /material|advisory|blocker|disposition|VERDICT/i);
  const facts = { introduced: true, reachable: true, demonstrable: true, actionable: true };
  const run = (consequence, extra = {}) => classify(JSON.stringify({
    ...facts, consequence, evidence: "x.js:7 writes the wrong value during a save.", ...extra,
  }), true);
  for (const [expected, categories] of Object.entries({
    block: ["data-loss", "wrong-operation", "silent-failure", "workflow-failure"],
    advisory: ["degradation", "recovery-guidance"],
    discard: ["cosmetic"],
  })) {
    for (const category of categories) {
      assert.ok(prompt.includes(category));
      const result = run(category, { disposition: "other", material: false });
      assert.equal(result.disposition, expected);
      assert.equal(result.consequence, category);
      assert.ok(!("material" in result));
      for (const key of Object.keys(facts)) {
        assert.equal(run(category, { [key]: false }).disposition, "discard");
        assert.throws(() => run(category, { [key]: undefined }));
      }
    }
  }
  assert.equal(run("none", { demonstrable: false }).disposition, "discard");
  for (const category of ["none", "block", "toString", "__proto__", ["cosmetic"], undefined]) {
    assert.throws(() => run(category));
  }
});

test("a consequence retry retains the same schema and budget", () => {
  const response = { introduced: true, reachable: true, demonstrable: true, actionable: true,
    evidence: "x.js:7 overwrites the previous value." };
  const decision = verifyClaim(instruction("/context", claim, true), ({ prompt, remaining }) => {
    assert.doesNotMatch(prompt, /material/);
    if (remaining === 25) return { result: JSON.stringify(response), turns: 4 };
    assert.equal(remaining, 21);
    return { result: JSON.stringify({ ...response, consequence: "data-loss" }), turns: 5 };
  }, true);
  assert.equal(decision.retries, 1);
  assert.equal(decision.disposition, "block");
});

test("retry only schema failures once with remaining turns; no implicit approval", () => {
  const valid = JSON.stringify({
    introduced: true, reachable: true, demonstrable: true, actionable: true, material: true,
    evidence: "x.js:7 loses changes when saves overlap.",
  });
  const budgets = [];
  const decision = verifyClaim("test", ({ remaining, minutes }) => {
    budgets.push(remaining);
    assert.ok(minutes > 0 && minutes <= 20);
    return { turns: "7", result: budgets.length === 1 ? "{}" : valid };
  });
  assert.deepEqual(budgets, [25, 18]);
  assert.equal(decision.turns, 14);
  assert.equal(decision.retries, 1);
  assert.equal(decision.disposition, "block");
  for (const [used, expected] of [[25, 1], [3, 2], [0, 1]]) {
    let calls = 0;
    assert.throws(() => verifyClaim("test", () => {
      calls++;
      if (!used) throw Error("runner failed");
      return { turns: used, result: "{}" };
    }));
    assert.equal(calls, expected);
  }
});
