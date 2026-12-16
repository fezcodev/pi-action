import assert from "node:assert/strict";
import { test } from "node:test";
import { verificationReport } from "./verify-format.mjs";

const row = { ids: [0], introduced: true, reachable: true, demonstrable: true, actionable: true,
  consequence: "data-loss", evidence: 'x.js:2 loses the literal "}],[{" when saving [1,].',
  title: "Saving overwrites work", impact: "The draft is lost.", fix: "Keep the draft." };
const report = { complete: true, decisions: [row] };
const original = JSON.stringify(report);

test("local formatting fixes misplaced array boundaries and trailing commas without editing quoted evidence", () => {
  const two = { complete: true, decisions: [row, { ...row, ids: [1, 2] }] };
  const text = JSON.stringify(two).replace('},{"ids"', '}],[{"ids"').replace('1,2]', '1,2,]').replace(/\]\}$/, ']]}');
  assert.deepEqual(verificationReport('```json\n' + text + '\n```'), { report: two, repair: "local" });
  assert.deepEqual(verificationReport(original), { report });
});

test("formatting never guesses missing punctuation, alters content or accepts conflicting answers", () => {
  for (const invalid of [original.replace('true,"decisions"', 'true "decisions"'), original.replace('[0]', '[2,0][0]?[2]:[2]'),
    original.slice(0, -1), original + original, original.replace('"complete":true', '"complete":false,"complete":true,'),
    " ".repeat(2) + original.replace('draft', 'x'.repeat(40000)).replace('true,"decisions"', 'true "decisions"')]) {
    assert.throws(() => verificationReport(invalid));
  }
});
