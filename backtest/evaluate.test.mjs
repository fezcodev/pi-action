import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { score, simulateDismissal } from "./evaluate.mjs";
import { shape } from "./diagnostics.mjs";
import { revisions } from "./descriptions.mjs";
import { historicalContext } from "../pr-review/evidence.mjs";
import { priorFindings } from "../pr-review/lifecycle.mjs";

const fixture = (n) => JSON.parse(readFileSync(new URL("./fixtures/" + n + ".json", import.meta.url)));

test("distinguishes optional findings and unknowns from required failures", () => {
  const f = fixture(20);
  const findings = [
    { id: 8, title: "Service ownership check matches substrings and can stop the wrong service" },
    { id: 3, title: "Different concern" },
  ];
  const { grades, failures } = score(findings, f.concepts, f.rounds[0].grade);
  assert.deepEqual(grades.allowed.ownership, [8]);
  assert.deepEqual(grades.unadjudicated, [3]);
  assert.deepEqual(failures, ["missing: stop", "missing: shared"]);
});

test("an async registry timeout isn't the picker regression; missing canary contradicts the edit", () => {
  const f = fixture(110);
  const findings = [
    { id: 1, title: "Async classifier registry lookup ignores timeout" },
    { id: 7, title: "Release without a recorded live canary" },
  ];
  const grade = f.rounds[5].grade;
  assert.deepEqual(score(findings, f.concepts, grade).failures, ["missing: picker", "forbidden: missingCanary"]);
  findings[1] = { id: 9, title: "Model picker uses a Promise like an array" };
  assert.deepEqual(score(findings, f.concepts, grade).failures, []);
});

test("resolve dismissal by meaning and use actual comment checks, never guess a number", () => {
  const f = fixture(29);
  const rule = f.scenarios.dismissal.rounds.at(-1).dismiss;
  const unrelated = { id: 1, title: "Idle fallback splits a turn" };
  const target = { id: 7, title: "A later app call still drops the client's turn end" };
  const open = [unrelated, target];
  const run = (xs) => simulateDismissal(xs, f.concepts, rule);
  assert.equal(run([unrelated]).status, "absent");
  assert.equal(run([...open, { ...target, id: 8 }]).status, "ambiguous");
  const result = priorFindings({ open, submitted: f.rounds[2].at }, [run(open).comment], () => true);
  assert.deepEqual(result.open, [unrelated]);
  assert.equal(result.dismissed[0].id, 7);
});

test("quoting intended behavior in the impact is not a second claim about the dismissed event order", () => {
  const f = fixture(29);
  const { dismiss, grade } = f.scenarios.seeded.rounds[0];
  const [earlier, later] = f.scenarios.seeded.seed.findings;
  const retained = { ...earlier, id: 1, impact: "Only a later app call may supersede a held end. Resources stay held." };
  const repeated = { ...later, id: 9, key: "reworded" };
  assert.equal(simulateDismissal([retained], f.concepts, dismiss).status, "absent");
  assert.equal(simulateDismissal([retained, repeated], f.concepts, dismiss).id, 9);
  assert.deepEqual(score([retained], f.concepts, grade).failures, []);
  assert.deepEqual(score([retained, repeated], f.concepts, grade).failures, ["forbidden: appEnd"]);
});

test("sort full revisions, respect review cutoff, reject missing edits", () => {
  const createdAt = "2026-01-01T00:00:00Z",
    lastEditedAt = "2026-01-02T00:00:00Z";
  const pr = {
    createdAt,
    lastEditedAt,
    body: "after",
    userContentEdits: {
      nodes: [
        { editedAt: lastEditedAt, diff: "after" },
        { editedAt: createdAt, diff: "before" },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const descriptions = revisions(pr);
  assert.equal(historicalContext({ descriptions }, { at: createdAt }).body, "before");
  assert.equal(historicalContext({ descriptions }, { at: lastEditedAt }).body, "after");
  assert.throws(() => revisions({ ...pr, body: "different" }));
  pr.userContentEdits.nodes.pop();
  assert.throws(() => revisions(pr));
  pr.userContentEdits.nodes = [];
  assert.deepEqual(revisions({ ...pr, lastEditedAt: null }), [{ at: createdAt, body: "after" }]);
});

test("response diagnostics report shape without leaking text", () => {
  const result = "VERDICT: approve\n{private-input";
  const meta = shape({ result, "format-repair": "true" });
  assert.deepEqual(meta, {
    repair: true,
    bytes: result.length,
    verdict: "approve",
    format: "object",
    closed: false,
    reason: "json",
  });
  assert.equal(shape({ result: "VERDICT: private-input" }).verdict, "invalid");
  assert.equal(shape({ result: "VERDICT: approve\n{}" }).reason, "schema");
});
