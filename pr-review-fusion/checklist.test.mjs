import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checklistTask } from "./checklist.mjs";
import { decideWithChecklist, parseGithubOutput } from "./fusion-lib.mjs";
import notesTool, { MAX_NOTES_BYTES } from "./notes-tool.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const temp = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-checklist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const finding = (key) => ({ key, path: "x.js", line: 1, title: key, cause: "Wrong.", impact: "Bad.", fix: "Check.", steps: "Any call.", conditions: [], consequence: "other" });
const answer = (...keys) => `VERDICT: ${keys.length ? "request-changes" : "approve"}\n${JSON.stringify({ fixed: [], findings: keys.map(finding) })}`;

test("the notes tool replaces one file that the model cannot choose, up to a size", async (t) => {
  const dir = temp(t), file = path.join(dir, "tried.md");
  let tool;
  process.env.PI_REVIEW_NOTES_FILE = file;
  t.after(() => delete process.env.PI_REVIEW_NOTES_FILE);
  notesTool({ registerTool: (definition) => (tool = definition) });
  assert.deepEqual([Object.keys(tool.parameters.properties), tool.parameters.additionalProperties], [["text"], false]);
  await tool.execute("1", { text: "1. a\n2. b", path: path.join(dir, "other.md") });
  await tool.execute("2", { text: "1. a: works" });
  assert.equal(readFileSync(file, "utf8"), "1. a: works");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(path.join(dir, "other.md")), false);
  await assert.rejects(tool.execute("3", { text: "ü".repeat(MAX_NOTES_BYTES / 2 + 1) }), /Nothing was written/);
  assert.equal(readFileSync(file, "utf8"), "1. a: works");
  rmSync(file);
  writeFileSync(path.join(dir, "target"), "safe");
  symlinkSync(path.join(dir, "target"), file);
  await assert.rejects(tool.execute("4", { text: "x" }), /ELOOP/);
  assert.equal(readFileSync(path.join(dir, "target"), "utf8"), "safe");
  delete process.env.PI_REVIEW_NOTES_FILE;
  assert.throws(() => notesTool({}), /not set/);
});

test("the runner gives the tool only to a reader that gets a notes file", (t) => {
  const dir = temp(t), provider = path.join(dir, "node_modules/@hank-warren/pi-cliproxyapi-provider");
  mkdirSync(provider, { recursive: true });
  writeFileSync(path.join(provider, "index.ts"), "");
  writeFileSync(path.join(dir, "offline.mjs"), "globalThis.fetch=async()=>Response.json({data:[{id:'m'}]});");
  writeFileSync(path.join(dir, "pi"), `#!${process.execPath}
const args = process.argv.slice(2);
if (!args.includes('--list-models')) require('node:fs').writeFileSync('call.json', JSON.stringify({ args, file: process.env.PI_REVIEW_NOTES_FILE }));
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: ${JSON.stringify(answer())} } }));
`, { mode: 0o755 });
  const call = (...extra) => {
    const { status, stdout } = spawnSync(process.execPath, ["--import", path.join(dir, "offline.mjs"), path.join(ROOT, "runner.mjs"), "--review", ...extra], {
      cwd: dir, encoding: "utf8",
      env: { HOME: dir, PATH: dir, RUNNER_TEMP: dir, PI_ACTION_CPA_API_KEY: "offline-fixture", PI_ACTION_CPA_BASE_URL: "https://example.invalid/v1",
        PI_ACTION_MODEL: "m", PI_ACTION_EXTENSION_DIR: dir, PI_ACTION_TOOLS: "read,ls", PI_ACTION_PROMPT: "Review." },
    });
    assert.equal(status, 0, stdout);
    const { args, file } = JSON.parse(readFileSync(path.join(dir, "call.json"), "utf8"));
    return { file, tools: args[args.indexOf("--tools") + 1], extensions: args.filter((a, i) => args[i - 1] === "--extension").length };
  };
  assert.deepEqual(call(), { file: undefined, tools: "read,ls", extensions: 1 });
  assert.deepEqual(call("--notes", "/n/tried.md"), { file: "/n/tried.md", tools: "read,ls,write_notes", extensions: 2 });
});

test("the checklist reader only adds: the others decide without it whenever it or they fail", () => {
  const run = (slot, status, verdict, extra) => ({ slot, requestedModel: slot, status, verdict, ...extra });
  const yes = (slot) => run(slot, "ok", "approve"), no = (slot) => run(slot, "ok", "request-changes");
  const quota = (slot) => run(slot, "rate-limited"), broken = (slot) => run(slot, "failed"), invalid = (slot) => run(slot, "failed", "", { invalid: true });
  const decide = (...runs) => { const d = decideWithChecklist(runs.slice(0, 2), runs[2]); return [d.action, d.alone.action]; };
  for (const c of [null, quota("C"), broken("C"), invalid("C")]) {
    assert.deepEqual(decide(yes("A"), yes("B"), c), ["short-circuit-approve", "short-circuit-approve"]);
    assert.deepEqual(decide(yes("A"), no("B"), c), ["synthesize", "synthesize"]);
    assert.deepEqual(decide(no("A"), quota("B"), c), ["passthrough", "passthrough"]);
  }
  assert.deepEqual(decide(yes("A"), yes("B"), yes("C")), ["short-circuit-approve", "short-circuit-approve"]);
  assert.deepEqual(decide(yes("A"), yes("B"), no("C")), ["synthesize", "short-circuit-approve"]);
  assert.deepEqual(decide(yes("A"), broken("B"), no("C")), ["synthesize", "passthrough"]);
  // It never stands in for the two.
  assert.deepEqual(decide(quota("A"), quota("B"), no("C")), ["rate-limited", "rate-limited"]);
  assert.deepEqual(decide(broken("A"), quota("B"), yes("C")), ["fail", "fail"]);
  assert.deepEqual(decide(yes("A"), invalid("B"), yes("C")), ["fail", "fail"]);
});

// The real fusion.mjs. Only the runner, which would call a model, is replaced.
function engine(t) {
  const root = temp(t), work = path.join(root, "work"), input = path.join(work, "in");
  for (const file of ["lib/common.mjs", "pr-review/format.mjs", "pr-review/lifecycle.mjs", "pr-review/review.mjs", "pr-review/contract.md",
    "pr-review-fusion/fusion.mjs", "pr-review-fusion/fusion-lib.mjs", "pr-review-fusion/checklist.mjs", "pr-review-fusion/programs.mjs"]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  writeFileSync(path.join(root, "runner.mjs"), `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { setOutput } from "./lib/common.mjs";
const slot = process.env.HOME.split("/").at(-2), says = JSON.parse(process.env.SAYS)[slot], notes = process.argv[4];
const { PI_ACTION_MODEL: model, PI_ACTION_FALLBACK_MODELS: fallback, PI_ACTION_THINKING: thinking, PI_ACTION_TOOLS: tools, PI_ACTION_MAX_TURNS: turns, PI_ACTION_PROMPT: prompt } = process.env;
const candidates = slot === "judge" ? /\\((reviewer-[^)]*)\\)/.exec(prompt)[1] : undefined;
appendFileSync(import.meta.dirname + "/calls", JSON.stringify({ slot, model, fallback, thinking, tools, turns, prompt, notes, candidates, leftover: candidates && existsSync(import.meta.dirname + "/work/runs/reviewer-c/notes") }) + "\\n");
if (notes) writeFileSync(notes, "1. try it");
setOutput("turns", "2"); setOutput("model-used", model);
if (says === "crash") { console.log("::error title=pi-action::boom"); process.exit(1); }
if (says === "quota") { setOutput("rate-limited", "true"); process.exit(0); }
setOutput("result", says);
`);
  return (says, { first = true, on = "true" } = {}) => {
    rmSync(work, { recursive: true, force: true });
    for (const f of ["calls", "outputs", "summary"]) rmSync(path.join(root, f), { force: true });
    mkdirSync(input, { recursive: true });
    const history = { open: [], dismissed: [], next: 1, scope: "full", round: first ? 1 : 2, ...(first === null ? {} : { first_review: first }) };
    writeFileSync(path.join(input, "review-history.json"), JSON.stringify(history));
    writeFileSync(path.join(input, "files.json"), '[{"filename":"x.js"}]');
    const { status, stdout } = spawnSync(process.execPath, [path.join(root, "pr-review-fusion/fusion.mjs")], {
      cwd: root, encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: path.join(root, "outputs"), GITHUB_STEP_SUMMARY: path.join(root, "summary"), SAYS: JSON.stringify(says),
        PI_FUSION_REPO: "o/r", PI_FUSION_PR: "1", PI_FUSION_CONTEXT_DIR: input, PI_FUSION_WORK_DIR: work, PI_FUSION_MODELS: "a, b", PI_FUSION_JUDGE_MODEL: "j",
        PI_ACTION_TOOLS: "read,bash", PI_ACTION_MAX_TURNS: "40", PI_FUSION_CHECKLIST: on },
    });
    const read = (f) => (existsSync(path.join(root, f)) ? readFileSync(path.join(root, f), "utf8") : "");
    const calls = read("calls").trim().split("\n").map((line) => JSON.parse(line));
    return { status, stdout, summary: read("summary"), out: parseGithubOutput(read("outputs")), calls, slots: calls.map((c) => c.slot).sort(), notesLeft: existsSync(path.join(work, "runs/reviewer-c/notes")) };
  };
}

test("a first review has the checklist reader with its own settings, and the judge gets its findings like any other", (t) => {
  const review = engine(t)({ "reviewer-a": answer(), "reviewer-b": answer(), "reviewer-c": answer("found"), judge: answer("found") });
  assert.equal(review.status, 0, review.stdout);
  const [a, c, judge] = ["reviewer-a", "reviewer-c", "judge"].map((slot) => review.calls.find((call) => call.slot === slot));
  assert.deepEqual([c.model, c.fallback, c.thinking, c.tools, c.turns], ["cpa/claude-opus-5-6", "cpa/gpt-6.3-astra", "medium", "read,grep,find,ls", "120"]);
  assert.ok(c.prompt.endsWith(checklistTask(20)) && c.prompt.startsWith(a.prompt));
  assert.match(c.prompt, /about 15 minutes/);
  assert.deepEqual([path.basename(c.notes), a.notes], ["tried.md", undefined]);
  assert.deepEqual([judge.candidates, judge.leftover, judge.notes], ["reviewer-a.md, reviewer-b.md, reviewer-c.md", false, undefined]);
  assert.match(review.out.result, /found/);
  assert.match(review.summary, /Reviewer C \(checklist\).*request-changes/);
});

test("later reviews, a history that does not say, and the switch leave it out", (t) => {
  const review = engine(t), says = { "reviewer-a": answer(), "reviewer-b": answer(), "reviewer-c": "crash" };
  for (const options of [{ first: false }, { first: null }, { on: "false" }, { on: "" }]) {
    const { status, slots, summary } = review(says, options);
    assert.deepEqual([status, slots], [0, ["reviewer-a", "reviewer-b"]]);
    assert.equal(/The checklist reader did not run/.test(summary), options.on === undefined);
  }
});

test("when the checklist reader fails, the review is that of the two others and the summary says so", (t) => {
  const review = engine(t), two = { "reviewer-a": answer(), "reviewer-b": answer("bug"), judge: answer("bug") };
  for (const bad of ["crash", "quota", "no verdict"]) {
    const { status, calls, out, summary, stdout } = review({ ...two, "reviewer-c": bad, "reviewer-c-retry": bad });
    assert.equal(status, 0, stdout);
    assert.equal(calls.find((c) => c.slot === "judge").candidates, "reviewer-a.md, reviewer-b.md");
    assert.match(out.result, /bug/);
    assert.equal(out["rate-limited"], "false");
    assert.match(summary, /Reviewer C \(checklist\).*(failed|rate-limited)[^]*The review went on without it/);
    assert.match(stdout, /::warning .*Reviewer C/);
  }
});

test("a judge that is needed only for the checklist reader cannot take the review of the others away", (t) => {
  const review = engine(t);
  for (const judge of ["crash", "quota", "no verdict"]) {
    const only = review({ "reviewer-a": answer(), "reviewer-b": answer(), "reviewer-c": answer("extra"), judge, "judge-retry": judge });
    assert.equal(only.status, 0, only.stdout);
    assert.deepEqual([only.out.result, only.out["model-used"], only.out["rate-limited"]], [answer(), "a + b", "false"]);
    assert.match(only.summary, /could not check what the checklist reader found/);
    const needed = review({ "reviewer-a": answer("bug"), "reviewer-b": answer(), "reviewer-c": answer("extra"), judge, "judge-retry": judge });
    assert.equal(needed.out.result, undefined);
  }
});

test("only the fusion action has the switch, on by default, and passes it on", () => {
  const action = (name) => readFileSync(path.join(ROOT, name, "action.yml"), "utf8");
  assert.match(action("pr-review-fusion"), /\n  checklist-reader:\n[^]*?\n    default: 'true'\n/);
  assert.match(action("pr-review-fusion"), /PI_FUSION_CHECKLIST: \$\{\{ inputs\.checklist-reader \}\}/);
  assert.doesNotMatch(action("pr-review"), /checklist/i);
});
