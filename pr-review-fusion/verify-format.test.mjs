import assert from "node:assert/strict";
import { test } from "node:test";
import { verificationReport } from "./verify-format.mjs";
import { reviewBehaviors } from "./behavioral.mjs";
import { releaseTurns, waitForTurn, withTurnPool } from "../lib/turn-pool.mjs";

const row = { ids: [0], introduced: true, reachable: true, demonstrable: true, actionable: true,
  consequence: "data-loss", evidence: 'x.js:2 loses the literal "}],[{" when saving [1,].',
  title: "Saving overwrites work", impact: "The draft is lost.", fix: "Keep the draft." };
const report = { complete: true, decisions: [row] };
const original = JSON.stringify(report);
const missingComma = original.replace('true,"decisions"', 'true "decisions"');

test("local formatting fixes misplaced array boundaries and trailing commas without editing quoted evidence", async () => {
  const two = { complete: true, decisions: [row, { ...row, ids: [1, 2] }] };
  const text = JSON.stringify(two).replace('},{"ids"', '}],[{"ids"').replace('1,2]', '1,2,]').replace(/\]\}$/, ']]}');
  const recovered = await verificationReport('```json\n' + text + '\n```', () => assert.fail("unexpected model call"));
  assert.deepEqual(recovered, { report: two, repair: "local" });
  assert.deepEqual(await verificationReport(original, assert.fail), { report });
});

test("formatting cannot alter evidence, flags, IDs, grouping, or accept conflicting answers", async () => {
  for (const output of [original.replace("draft", "version"), original.replace('"introduced":true', '"introduced":false'),
    original.replace('[0]', '[2]'), original.replace('data-loss', 'cosmetic'), original + original, missingComma]) {
    let attempts = 0;
    await assert.rejects(verificationReport(missingComma, () => { attempts++; return output; }));
    assert.equal(attempts, 1);
  }
  for (const invalid of [original.replace('[0]', '[2,0][0]?[2]:[2]'), original.slice(0, -1), original + original,
    original.replace('"complete":true', '"complete":false,"complete":true,'), " ".repeat(2) + missingComma.replace('draft', 'x'.repeat(40000))]) {
    await assert.rejects(verificationReport(invalid, () => original));
  }
});

test("one tool-free repair spends only remaining judge turns and preserves the blocker", async () => {
  const calls = [];
  const run = judgeTurns => reviewBehaviors({ files: [{ filename: "x.js", additions: 1, deletions: 0, patch: "+return 1" }],
    history: { open: [], dismissed: [], next: 1 }, limits: { turns: 5, minutes: 1 }, judgeTurns,
    slots: ["alpha"], judge: "judge", contextDir: "ctx", slotContext: () => "ctx", maxAdvisories: 1,
    ask: async ({ name, slot, prompt, turns, noTools, turnPool }) => {
      calls.push(name);
      if (slot === "alpha") return { model: slot, turns: 1, text: JSON.stringify({ complete: true,
        coverage: [{ path: "x.js", behavior: "Check save" }], claims: [{ path: "x.js", line: 2, title: row.title,
          trigger: "Save", expected: "Keep draft", actual: "Lost", uncertainty: "" }] }) };
      if (name === "verify-1") return { model: slot, turns: 2, text: missingComma };
      assert.equal(name, "format-verify-1");
      assert.equal(noTools, true);
      assert.equal(turnPool, undefined);
      assert.equal(turns, 1);
      assert.doesNotMatch(prompt, /ctx/);
      return { model: slot, turns: 1, text: original };
    } });
  const result = await run(3);
  assert.match(result.result, /^VERDICT: request-changes/);
  assert.equal(JSON.parse(result.result.split("\n")[1]).findings[0].cause, row.evidence);
  assert.deepEqual(result.repairs, [{ name: "verify-1", repair: "tool-free" }]);
  assert.equal(result.stats.judgeTurns, 3);
  await assert.rejects(run(2), /budget exhausted/);
  assert.equal(calls.filter(n => n.startsWith("format-")).length, 1);
});

test("wait ends at the deadline and cannot spend an expired or already claimed turn", async () => {
  await withTurnPool(2, dir => {
    const start = Date.now();
    assert.equal(waitForTurn(dir, start + 30), false);
    assert.ok(Date.now() - start < 1500);
    releaseTurns(dir, 1, 0);
    assert.equal(waitForTurn(dir, start), false);
    assert.equal(waitForTurn(dir, Date.now() + 1000), true);
    assert.equal(waitForTurn(dir, Date.now() + 1000), false);
  });
});
