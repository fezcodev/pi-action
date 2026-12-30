import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { newDeclines, objection, parseDecline, parseLook } from "./declines.mjs";
import { checkpoint, parseCommand, prepareHistory, priorFindings, publication } from "./lifecycle.mjs";

const bot = "pi[bot]";
const finding = (key, line) => ({ key, title: `Bug ${key}`, path: "x.js", line, cause: "Cause.", impact: "Impact.", fix: "Fix.", steps: "Every run.", conditions: [], consequence: "other" });
const answer = (findings, fixed = []) => `VERDICT: ${findings.length ? "request-changes" : "approve"}\n${JSON.stringify({ findings, fixed })}`;
const says = (id, body, at = "2026-01-01T02:00:00Z") => ({ id, body, author: "owner", author_type: "User", created_at: at, updated_at: at });
const code = (changed = "") => Array.from({ length: 40 }, (_, i) => `line ${i + 1}${i === 9 ? changed : ""}`).join("\n");

test("a decline names one finding and is never a dismissal", () => {
  assert.deepEqual(parseDecline("@pi agent declines 2: It cannot happen.\nSee x.js:4."), { id: 2, evidence: "It cannot happen.\nSee x.js:4." });
  assert.equal(parseCommand("@pi agent declines 2: It cannot happen."), null);
  for (const body of ["@pi agent declines 2", "@pi agent declines 1, 2: no", "@pi agent declines all: no", "> @pi agent declines 1: no", "@pi dismiss 1 no"]) assert.ok(!parseDecline(body), body);
  const previous = { submitted: "2026-01-01T01:00:00Z" };
  assert.deepEqual(priorFindings(previous, [says(1, "@pi agent declines 1: no")], () => true).accepted, []);
});

test("only a new, unedited decline of an open finding by someone with write access counts", () => {
  const open = [{ id: 1 }, { id: 2 }];
  const comments = [says(5, "@pi agent declines 1: seen"), says(6, "@pi agent declines 1: old"), says(7, "@pi agent declines 1: new"), says(8, "@pi agent declines 9: gone"), { ...says(9, "@pi agent declines 2: edited"), updated_at: "later" }];
  const previous = { declined: [{ id: 1, seen: 5 }] };
  assert.deepEqual(newDeclines(previous, open, comments, () => true), [{ id: 1, evidence: "new", comment: 7 }]);
  assert.deepEqual(newDeclines(previous, open, comments, () => false), []);
  assert.deepEqual(newDeclines({ ...previous, afterPartial: true }, open, comments, () => true), []);
});

test("only one clear decision with a reason counts", () => {
  const said = parseLook("I looked.\n**DECISION:** wait\nGROUND: `not-true`\nPROOF: `x.js:4`, y.js:7\nREASON: Nobody passes null. <!-- x -->");
  assert.deepEqual(said, { decision: "wait", ground: "not-true", proof: [{ path: "x.js", line: 4 }, { path: "y.js", line: 7 }], reason: "Nobody passes null.  x" });
  assert.deepEqual(parseLook("DECISION: fix\nREASON: It loses data."), { decision: "fix", reason: "It loses data." });
  for (const text of ["", undefined, "DECISION: unclear\nREASON: Hm.", "DECISION: wait", "DECISION: wait\nDECISION: fix\nREASON: Both.", "DECISION: fix, wait or unclear\nREASON: …"]) assert.equal(parseLook(text), undefined);
});

test("the code decides whether a ground clears", () => {
  const code = { textOf: (file) => (file === "x.js" ? "old\n\nnew" : ""), added: new Set(["x.js:3"]) };
  const facts = { conditions: [{ kind: "timing", what: "Two at once." }], consequence: "other" };
  const why = (ground, where, over = {}) => objection({ ground, proof: where.map(([path, line]) => ({ path, line })) }, { ...facts, ...over }, code);
  for (const ground of ["not-true", "rare", "outside"]) assert.equal(why(ground, [["x.js", 1]]), undefined, ground);
  for (const where of [[], [["x.js", 2]], [["x.js", 9]], [["gone.js", 1]], [["../x.js", 1]], [["/x.js", 1]]]) assert.match(why("not-true", where), /nothing that proves it/);
  assert.match(why(undefined, [["x.js", 1]]), /nothing that proves it/);
  assert.match(why("outside", [["x.js", 3]]), /new in this pull request/);
  for (const conditions of [[], undefined]) assert.match(why("rare", [["x.js", 1]], { conditions }), /no bad luck/);
  assert.equal(why("not-true", [["x.js", 1]], { conditions: [] }), undefined);
  for (const consequence of ["data-loss", "security", "wrong-action", undefined]) assert.match(why("rare", [["x.js", 1]], { consequence }), /serious/);
});

/** Runs the real script with a stand-in for the model, on a review with two open findings. */
function world(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-look-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["lib", "pr-review", "pr-review-fusion"]) cpSync(path.join(import.meta.dirname, "..", dir), path.join(root, dir), { recursive: true });
  writeFileSync(
    path.join(root, "runner.mjs"),
    `import { appendFileSync } from "node:fs";
import { setOutput } from "./lib/common.mjs";
appendFileSync(process.env.PROMPTS, process.env.PI_ACTION_PROMPT + "\\0");
if (process.env.SAYS === "crash") process.exit(1);
setOutput("model-used", "cpa/judge");
setOutput("result", process.env.SAYS);`
  );
  const dir = path.join(root, "in");
  mkdirSync(dir);
  let reviews = [];
  const files = [{ filename: "x.js", additions: 40 }];
  const a = "a".repeat(40);
  const post = (history, pr, result) => {
    const plan = publication({ history, pr, files, result, mode: "verdict", repo: "o/r", textOf: (file) => readFileSync(path.join(history.root ?? root, file), "utf8") });
    const state = plan.event === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED";
    if (plan.reuse) reviews.at(-1).body = plan.body;
    else reviews.push({ id: reviews.length + 1, author: bot, body: plan.body, state, submitted_at: "2026-01-01T01:00:00Z" });
    return plan;
  };
  const historyOf = (pr, comments) => {
    const previous = checkpoint(reviews, bot);
    const found = priorFindings(previous, comments, () => true);
    const history = prepareHistory({ round: 1, round_cap: 3 }, pr, previous, found, bot);
    if (previous) history.declines = newDeclines(previous, found.open, comments, () => true);
    return history;
  };
  const prAt = (head) => ({ title: "Count records", body: "Adds the import.", head_sha: head, base: "main", base_sha: "b".repeat(40) });
  post(historyOf(prAt(a), []), prAt(a), answer([finding("one", 10), finding("two", 30)]));
  function run(comments, { said = "", head = a, text = code(), result, ...env } = {}) {
    writeFileSync(path.join(root, "x.js"), text);
    writeFileSync(path.join(root, "prompts"), "");
    writeFileSync(path.join(dir, "pr.json"), JSON.stringify(prAt(head)));
    writeFileSync(path.join(dir, "review-history.json"), JSON.stringify(historyOf(prAt(head), comments)));
    const proc = spawnSync(process.execPath, [path.join(root, "pr-review/second-look.mjs")], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: root, PI_CONTEXT_DIR: dir, PROMPTS: path.join(root, "prompts"), SAYS: said, ...env } });
    assert.equal(proc.status, 0, proc.stderr);
    const history = JSON.parse(readFileSync(path.join(dir, "review-history.json"), "utf8"));
    assert.deepEqual(history.previous, checkpoint(reviews, bot), "posting refuses a changed checkpoint");
    const plan = post(history, prAt(head), result);
    return { history, plan, reviews, prompts: readFileSync(path.join(root, "prompts"), "utf8").split("\0").filter(Boolean) };
  }
  return run;
}

const wait = "DECISION: wait\nGROUND: not-true\nPROOF: x.js:3\nREASON: Nobody passes null.";
const fix = "DECISION: fix\nREASON: Every import does it.";

test("cleared: the finding is settled without a new review, and with the last one the block ends", (t) => {
  const run = world(t);
  const one = says(11, "@pi agent declines 1: It cannot happen.");
  const first = run([one], { said: wait });
  assert.equal(first.prompts.length, 1);
  assert.match(first.prompts[0], /"title": "Count records"[^]*"title": "Bug one"[^]*"claim_b": "It cannot happen\."/);
  assert.doesNotMatch(first.prompts[0], /Bug two|\bround|reviewer|judge/i);
  assert.equal(first.history.settled, true);
  assert.deepEqual([first.plan.event, first.plan.state.open.map((f) => f.id)], ["REQUEST_CHANGES", [2]]);
  assert.match(first.plan.visible, /declined finding 1, “Bug one”, and a second look cleared it: Nobody passes null\./);
  const second = run([one, says(12, "@pi agent declines 2: Nor can this.")], { said: wait });
  assert.equal(second.prompts.length, 1, "the first one is not judged again");
  assert.equal(second.plan.event, "APPROVE");
  // A later review cannot bring it back.
  assert.throws(() => run([one], { head: "c".repeat(40), result: answer([finding("one", 10)]) }), /dismissed finding key/);
});

test("kept: the block stays, its review says why, and only changed code opens it again", (t) => {
  const run = world(t);
  const one = says(11, "@pi agent declines 1: It cannot happen.");
  const { plan, reviews } = run([one], { said: fix });
  assert.equal(reviews.length, 1, "the same review, updated");
  assert.match(plan.visible, /An agent declined this, and it waits for the owner\. A second look kept it: Every import does it\./);
  assert.deepEqual([plan.state.declined[0].id, plan.state.declined[0].comment, plan.state.declined[0].judged, plan.state.lines], [1, 11, true, 40]);
  const again = says(12, "@pi agent declines 1: Really not.");
  const same = run([one, again], { said: wait, text: `new line\n${code()}` });
  assert.equal(same.prompts.length, 0, "its lines only moved");
  assert.deepEqual([same.plan.state.declined[0].comment, same.plan.state.declined[0].seen], [11, 12]);
  const head = "c".repeat(40);
  const still = answer([{ ...finding("one", 10), id: 1 }, { ...finding("two", 30), id: 2 }]);
  const pushed = run([one, again], { head, text: code(" changed"), result: still });
  assert.deepEqual([pushed.prompts.length, pushed.history.settled, pushed.plan.state.declined.length], [0, undefined, 1]);
  const third = run([one, again, says(13, "@pi agent declines 1: Now it cannot.")], { head, text: code(" changed"), said: wait });
  assert.deepEqual([third.prompts.length, third.plan.state.open.map((f) => f.id), third.plan.state.declined], [1, [2], []]);
});

test("a decline judged on a push remembers the code at the finding's new line", (t) => {
  const run = world(t);
  const one = says(11, "@pi agent declines 1: No.");
  const moved = (changed) => `${"new\n".repeat(20)}${code(changed)}`;
  const still = answer([{ ...finding("one", 30), id: 1 }, { ...finding("two", 50), id: 2 }]);
  const head = "c".repeat(40);
  assert.equal(run([one], { head, said: fix, text: moved(), result: still }).prompts.length, 1);
  const again = says(12, "@pi agent declines 1: Now it cannot.");
  assert.equal(run([one, again], { head, said: wait, text: moved() }).prompts.length, 0);
  assert.equal(run([one, again, says(13, "@pi agent declines 1: Changed.")], { head, said: wait, text: moved(" changed") }).prompts.length, 1);
});

for (const [name, said, env, reason] of [
  ["fails", "crash", {}, /no clear answer/],
  ["is unclear", "DECISION: unclear\nREASON: Hm.", {}, /no clear answer/],
  ["proves nothing", wait.replace("x.js:3", "x.js:300"), {}, /would let it wait, but it pointed to nothing that proves it\. It said: Nobody passes null\./],
  ["says rare against the review's facts", wait.replace("not-true", "rare"), {}, /the review recorded no bad luck/],
  ["is switched off", wait, { PI_SECOND_LOOK: "false" }, /switched off/],
]) {
  test(`a second look that ${name} leaves the block and says so`, (t) => {
    const { plan } = world(t)([says(11, "@pi agent declines 1: No.")], { said, ...env });
    assert.deepEqual([plan.event, plan.state.open.length, plan.state.declined[0].judged], ["REQUEST_CHANGES", 2, false]);
    assert.match(plan.state.declined[0].reason, reason);
  });
}

test("a comment that an earlier run took in already starts no new review, and `@pi review` does", (t) => {
  const run = world(t);
  const both = [says(11, "@pi agent declines 1: No."), says(12, "@pi agent declines 2: No.")];
  assert.equal(run(both, { said: fix }).prompts.length, 2);
  const event = path.join(mkdtempSync(path.join(tmpdir(), "pi-event-")), "event.json");
  t.after(() => rmSync(path.dirname(event), { recursive: true, force: true }));
  const on = (body, more = {}) => {
    writeFileSync(event, JSON.stringify({ comment: { body } }));
    return run(both, { GITHUB_EVENT_NAME: "issue_comment", GITHUB_EVENT_PATH: event, ...more });
  };
  const second = on(both[1].body);
  assert.deepEqual([second.prompts.length, second.history.settled, second.reviews.length, second.plan.state.declined.length], [0, true, 1, 2]);
  const still = answer([{ ...finding("one", 10), id: 1 }, { ...finding("two", 30), id: 2 }]);
  assert.equal(on("@pi review", { result: still }).history.settled, undefined);
  assert.equal(on(both[1].body, { result: still, head: "c".repeat(40) }).history.settled, undefined, "a commit nobody reviewed yet");
  second.reviews.at(-1).state = "DISMISSED";
  assert.equal(on(both[1].body, { result: answer([]), head: "c".repeat(40) }).history.settled, undefined, "a dismissed review is not brought back");
});

test("a dismissal written while the last run was at work is not lost", () => {
  const previous = { submitted: "2026-01-01T03:00:00Z", seen: 11, open: [{ id: 1 }, { id: 2 }], dismissed: [] };
  const why = [];
  const settle = (comments, over = {}) => priorFindings({ ...previous, ...over }, comments, () => true, (reason) => why.push(reason)).open.map((f) => f.id);
  assert.deepEqual(settle([says(11, "@pi dismiss 1 Seen."), says(12, "@pi dismiss 2 Known.")]), [1]);
  assert.deepEqual(settle([says(12, "@pi dismiss 2 Known.")], { seen: undefined }), [1, 2], "a checkpoint of before");
  assert.deepEqual(why, []);
  assert.deepEqual(settle([says(12, "@pi dismiss all Known.")]), [1, 2], "he had not seen that review");
  assert.deepEqual(why, ["Comment must follow the review."]);
});

test("a dismissal on a reviewed commit starts no new review; on a new commit the reviewers run", (t) => {
  const run = world(t);
  const dismissed = run([says(11, "@pi dismiss 1 Known.")]);
  assert.deepEqual([dismissed.history.settled, dismissed.plan.state.open.map((f) => f.id)], [true, [2]]);
  const pushed = run([], { head: "c".repeat(40), result: answer([], [{ id: 2, path: "x.js", line: 30, evidence: "The value is checked first now." }]) });
  assert.deepEqual([pushed.history.settled, pushed.plan.event], [undefined, "APPROVE"]);
});
