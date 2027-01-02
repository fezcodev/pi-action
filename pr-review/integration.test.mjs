import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { parseGithubOutput } from "../pr-review-fusion/fusion-lib.mjs";

const answer = (findings, fixed = []) =>
  `VERDICT: ${findings.length ? "request-changes" : "approve"}\n${JSON.stringify({
    findings,
    fixed: fixed.map((id) => ({
      id,
      path: "x.js",
      line: 1,
      evidence: "The corrected count now excludes empty entries.",
    })),
  })}`;
const bug = {
  key: "count",
  path: "x.js",
  title: "Counting",
  line: 1,
  cause: "Wrong input.",
  impact: "Incorrect total.",
  fix: "Check it.",
  steps: "Every import.",
  conditions: [],
  consequence: "other",
};

function github(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-gh-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name, data) => writeFileSync(path.join(dir, name), JSON.stringify(data));
  const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  save("files.json", [{ filename: "x.js" }]);
  save("db.json", []);
  writeFileSync(
    path.join(dir, "gh"),
    `#!${process.execPath}
const fs = require('node:fs');
const read = name => JSON.parse(fs.readFileSync(name));
const args = process.argv.slice(2);
const data = read('db.json');
const pr = read('pr.json');
const send = v => console.log(JSON.stringify(v));
if (args[1] === 'graphql') {
  if (args.some(a => a.includes('viewer { login }'))) console.log('pi[bot]');
  else if (args.some(a => a.includes('minimizeComment'))) fs.writeFileSync('collapsed','yes');
  else send({data:{repository:{pullRequest:{headRefOid:pr.head_sha, baseRefName:'main',reviews:{nodes:data.map(r => ({...r,id:r.node_id,databaseId:r.id,viewerDidAuthor:true,submittedAt:r.submitted_at,isMinimized:false}))}}}}});
} else if (args[1].includes('/check-runs')) {
  if (!args.includes('--paginate') || !args.at(-1).includes('tojson')) process.exit(1);
  const check = {conclusion:'success',completed_at:'2026-01-01T00:00:01Z',head_sha:pr.head_sha};
  send({...check,name:'Test'});
  if (process.env.FAIL_PAGE) process.exit(1);
  send({...check,name:'Build'});
} else if (args.includes('--paginate')) data.forEach(send);
else if (args[1].includes('/compare/')) {
  if (!args.includes('--jq') && process.env.REFUSE_DIFF) process.exit(1);
  console.log(args.at(-1).includes('merge_base') ? process.env.MERGE_BASE : args.includes('--jq') ? 'ahead' : 'delta');
}
else if (args[2] === 'GET' && args[3].endsWith('permission')) send({permission:'write'});
else if (args[2] === 'GET') send({state:'open',head:{sha:pr.head_sha},base:{ref:pr.base,sha:'f'.repeat(40)}});
else {
  const input = JSON.parse(fs.readFileSync(0,'utf8'));
  if (input.event === 'APPROVE' && process.env.DENY_APPROVAL) {
    console.error('GitHub Actions is not permitted to approve pull requests (HTTP 403)');
    process.exit(1);
  }
  if (args[2] === 'PUT') {
    if (!args[3].endsWith('/reviews/'+data.at(-1).id)) process.exit(1);
    data.at(-1).body = input.body;
  }
  else if (args[2] === 'POST') data.push({...input,id:data.length+1,node_id:'node'+data.length,
    user:{type:'Bot',login:process.env.BOT || 'pi[bot]'},state:{APPROVE:'APPROVED',COMMENT:'COMMENTED',REQUEST_CHANGES:'CHANGES_REQUESTED'}[input.event],
    submitted_at:'2026-01-01T01:00:0'+data.length+'Z'});
  else process.exit(1);
  fs.writeFileSync('db.json',JSON.stringify(data));
  send(data.at(-1));
}
`,
    { mode: 0o755 }
  );
  function run(head, result, comments = [], extra = {}) {
    writeFileSync(path.join(dir, "outputs"), "");
    save("pr.json", { head_sha: head, base: "main", base_sha: "b".repeat(40) });
    save(
      "reviews.json",
      read("db.json").map((r) => ({ ...r, author: r.user.login, author_type: r.user.type }))
    );
    save("issue-comments.json", comments);
    const env = {
      PATH: dir + path.delimiter + process.env.PATH,
      PI_REVIEW_BOT: extra.BOT || "resolve-viewer",
      PI_MODEL_USED: "cpa/test-model",
      GITHUB_OUTPUT: path.join(dir, "outputs"),
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_RUN_ID: "11",
      PI_FETCH_CHECKS: "true",
      PI_REPO: "org/repo",
      PI_CONTEXT_DIR: dir,
      PI_PR: "10",
      PI_HEAD_SHA: head,
      PI_BASE_REF: "main",
      PI_RESULT: result,
      ...extra,
    };
    for (const file of ["fetch-history.mjs", "apply.mjs"])
      execFileSync(process.execPath, [path.join(import.meta.dirname, file)], { cwd: dir, env });
    return read("db.json");
  }
  const outputs = () => parseGithubOutput(readFileSync(path.join(dir, "outputs"), "utf8"));
  return { dir, run, read, outputs };
}

test("approval denial reuses a fallback comment, but successful approval supersedes it", (t) => {
  const { run, outputs } = github(t);
  const head = "a".repeat(40);
  const blocked = { BOT: "github-actions[bot]", DENY_APPROVAL: "true" };
  assert.equal(run(head, answer([]), [], blocked)[0].state, "COMMENTED");
  assert.equal(outputs().event, "COMMENT");
  const retry = run(head, answer([]), [], { ...blocked, GITHUB_RUN_ID: "24" });
  assert.equal(retry.length, 1);
  assert.match(retry[0].body, /actions\/runs\/24/);
  assert.equal(outputs().event, "");
  const restored = run(head, answer([]), [], { BOT: blocked.BOT });
  assert.equal(restored.length, 2);
  assert.equal(restored[1].state, "APPROVED");
  assert.equal(outputs().event, "APPROVE");
});

test("check pagination failure drops incomplete metadata, and the reviewer never reads what a comment settles", (t) => {
  const { run, read } = github(t);
  const head = "a".repeat(40);
  run(head, answer([bug]));
  const says = (id, body) => ({ author: "h", author_type: "User", id, body, created_at: "2026-01-01T02:00:00Z" });
  run(head, answer([]), [says(1, "Left finding 1 as it is: rare."), says(2, "Looks fine.")], { FAIL_PAGE: "true" });
  assert.deepEqual(read("pr.json").checks, []);
  assert.deepEqual(read("issue-comments.json").map((c) => c.id), [2]);
  assert.deepEqual(read("db.json").map((r) => r.state), ["CHANGES_REQUESTED", "APPROVED"]);
});

test("prefetch → apply: same finding updates existing checkpoint, authorized dismissal clears it, old block collapses", (t) => {
  const { dir, run, read, outputs } = github(t);
  const a = "a".repeat(40),
    b = "c".repeat(40);
  assert.equal(run(a, answer([bug]), [], { PI_DRY_RUN: "true" }).length, 0);
  const first = run(a, answer([bug]));
  assert.equal(first[0].state, "CHANGES_REQUESTED");
  assert.deepEqual(read("pr.json").checks.map((c) => c.name), ["Test", "Build"]);
  assert.ok(first[0].body.includes("Automated review by Pi (`test-model`)"));
  const refreshed = run(b, answer([{ ...bug, id: 1 }]), [], { PI_MODEL_USED: "model1 + model2", GITHUB_RUN_ID: "12" });
  assert.equal(refreshed.length, 1);
  assert.ok(refreshed[0].body.includes(`/blob/${b}/x.js#L1`));
  assert.match(refreshed[0].body, /model1 \+ model2.*actions\/runs\/12/);
  assert.equal(outputs().event, "");
  assert.equal(read("review-history.json").scope, "incremental");
  const second = run(b, answer([{ ...bug, id: 1, line: 4 }]));
  assert.match(second[0].body, /x.js#L4/);
  assert.equal(second.length, 1);
  assert.notEqual(first[0].body, second[0].body);
  const date = "2026-01-01T01:01:00Z";
  const end = run(b, answer([]), [
    { author: "h", author_type: "User", id: 1, body: "@pi dismiss 1 intentional", created_at: date, updated_at: date },
  ]);
  assert.equal(end.length, 2);
  assert.equal(end[1].state, "APPROVED");
  assert.equal(read("review-history.json").dismissed.length, 1);
  assert.equal(readFileSync(path.join(dir, "collapsed"), "utf8"), "yes");
});

test("a diff that GitHub refuses comes from git: as GitHub would give it, with nothing left behind", (t) => {
  const { dir, run, read } = github(t);
  const origin = path.join(dir, "org/repo");
  mkdirSync(origin, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", origin, ...args], { encoding: "utf8" });
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=T", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "c");
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q", "-b", "main");
  const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
  writeFileSync(path.join(origin, "old.js"), text);
  writeFileSync(path.join(origin, "logo"), Buffer.from([0, 1]));
  const fork = commit();
  git("checkout", "-qb", "pr");
  rmSync(path.join(origin, "old.js"));
  writeFileSync(path.join(origin, "new.js"), text + "\x1b[1m\n");
  writeFileSync(path.join(origin, "logo"), Buffer.from([0, 2]));
  const head = commit();
  git("checkout", "-q", "main");
  writeFileSync(path.join(origin, "only-on-main"), "x");
  const base = commit();

  const env = { PATH: dir + path.delimiter + process.env.PATH, RUNNER_TEMP: path.join(dir, "temp"), GITHUB_SERVER_URL: `file://${dir}` };
  mkdirSync(env.RUNNER_TEMP);
  const out = path.join(dir, "diff.patch");
  const script = path.join(import.meta.dirname, "git-diff.mjs");
  const make = (mergeBase) =>
    execFileSync(process.execPath, [script, "org/repo", base, head, out], { cwd: dir, env: { ...env, MERGE_BASE: mergeBase }, stdio: "pipe" });
  writeFileSync(path.join(dir, "pr.json"), "{}");
  make(fork);
  const patch = readFileSync(out, "utf8");
  assert.match(patch, /^diff --git a\/logo b\/logo\n.*\nBinary files a\/logo and b\/logo differ$/m);
  assert.match(patch, /^rename from old\.js\nrename to new\.js$/m);
  assert.match(patch, /^\+\x1b\[1m$/m);
  assert.doesNotMatch(patch, /only-on-main/);
  assert.throws(() => make("e".repeat(40)), (e) => e.status === 1);
  assert.deepEqual(readdirSync(env.RUNNER_TEMP), []);

  const refused = { ...env, MERGE_BASE: fork, REFUSE_DIFF: "true" };
  run(fork, answer([bug]));
  run(head, answer([{ ...bug, id: 1 }]), [], refused);
  assert.equal(read("review-history.json").scope, "incremental");
  assert.equal(readFileSync(path.join(dir, "since-last-review.patch"), "utf8"), patch);
  run(base, answer([{ ...bug, id: 1 }]), [], { ...refused, MERGE_BASE: "e".repeat(40) });
  assert.equal(read("review-history.json").scope, "full");
  assert.match(read("review-history.json").since_last_review_unavailable, /neither GitHub nor git/);
});

test("partial reviews keep round, numbers and what was left, and never approve", (t) => {
  const { run, read } = github(t);
  const partial = { PI_PARTIAL_DIFF: "true" };
  const left = { author: "h", author_type: "User", id: 1, body: "Left finding 1 as it is: rare.", created_at: "2026-01-01T02:00:00Z" };
  run("a".repeat(40), answer([bug, { ...bug, key: "other" }]), [], partial);
  const second = run("c".repeat(40), answer([], [2]), [left], partial);
  assert.deepEqual(second.map((r) => r.state), ["CHANGES_REQUESTED", "COMMENTED"]);
  const { round, scope, dismissed } = read("review-history.json");
  assert.deepEqual([round, scope, dismissed.map((f) => f.key)], [2, "full", ["count"]]);
  assert.throws(() => run("d".repeat(40), answer([bug]), [left]), (e) => /dismissed finding key/.test(e.stdout));
  const complete = run("d".repeat(40), answer([]), [left]);
  assert.deepEqual([complete.at(-1).state, read("review-history.json").round], ["APPROVED", 3]);

  // Partial reviews of older versions have no state: their rounds count, and comments on them settle nothing new.
  const old = github(t);
  const db = old.run("a".repeat(40), answer([bug]), [], partial);
  db[0].body = db[0].body.replace(/<!-- pi-review-v1:.*/, "");
  writeFileSync(path.join(old.dir, "db.json"), JSON.stringify(db));
  const first = old.run("d".repeat(40), answer([bug]), [left]);
  assert.match(first.at(-1).body, /\*\*2\. Counting/);
  assert.equal(old.read("review-history.json").round, 2);
  old.run("e".repeat(40), answer([{ ...bug, id: 2 }]), [left]);
  assert.deepEqual(old.read("review-history.json").open.map((f) => f.id), [2]);
});

test("a rare case reaches the run summary only; a block warns, or fails the step when asked to", (t) => {
  const { dir, run, read } = github(t);
  const rare = { ...bug, key: "race", title: "Late write", conditions: [{ kind: "timing", what: "Two runs overlap." }] };
  run("a".repeat(40), answer([bug]));
  const reviews = run("c".repeat(40), answer([rare], [1]));
  assert.equal(reviews.at(-1).state, "APPROVED");
  assert.doesNotMatch(reviews.at(-1).body, /Late write/);
  assert.match(readFileSync(path.join(dir, "summary"), "utf8"), /not work for this PR[^]*Late write[^]*Two runs overlap/);
  const next = { ...bug, key: "other" };
  assert.throws(
    () => run("d".repeat(40), answer([next]), [], { PI_FAIL_ON_BLOCK: "true" }),
    (e) => e.status === 1 && /::error.*Changes requested: 1 blocking/.test(e.stdout)
  );
  assert.equal(read("db.json").at(-1).state, "CHANGES_REQUESTED");
});

test("offline replay uses git objects, not uncommitted changes, and reports expectation failures", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-replay-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const add = (value) => {
    writeFileSync(path.join(cwd, "x.js"), value);
    git("add", "x.js");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "snapshot"
    );
    return git("rev-parse", "HEAD");
  };
  const base = add("0");
  const head = add("1");
  const last = add("2");
  writeFileSync(path.join(cwd, "x.js"), "uncommitted");
  const fixture = {
    base,
    rounds: [
      { head, result: answer([bug]) },
      { head: last, result: answer([], [1]), expect: { open: 0 } },
    ],
  };
  const replay = (...args) => {
    writeFileSync(path.join(cwd, "test.json"), JSON.stringify(fixture));
    return JSON.parse(
      execFileSync(
        process.execPath,
        [path.resolve(import.meta.dirname, "../backtest/cli.mjs"), "--fixture", "test.json", ...args],
        { cwd, encoding: "utf8" }
      )
    );
  };
  const report = replay();
  assert.deepEqual(
    report.rows.map((r) => r.scope),
    ["full", "incremental"]
  );
  assert.equal(report.rows[1].fixed, 1);
  fixture.rounds[1].expect.open = 5;
  assert.throws(replay, (e) => e.status === 1 && JSON.parse(e.stdout).rows[1].failures[0] === "open");
  assert.equal(readFileSync(path.join(cwd, "x.js"), "utf8"), "uncommitted");

  const scenario = JSON.parse(readFileSync(new URL("../backtest/fixtures/29.json", import.meta.url)));
  scenario.base = base;
  scenario.rounds[2].head = last;
  for (const f of scenario.scenarios.seeded.seed.findings) f.path = "x.js";
  Object.assign(fixture, scenario);
  const seeded = replay("--scenario", "seeded", "--checkpoint", "seed.json");
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.publications, 1);
  assert.deepEqual(seeded.rows[0].simulation, { target: "appEnd", status: "accepted", id: 2, remaining: [1] });
  assert.deepEqual(replay("--scenario", "seeded", "--resume", "seed.json"), seeded);

  // Exercise the actual CLI + fusion processes, but replace only the model boundary.
  const root = path.join(cwd, "engine");
  for (const file of [
    "backtest/cli.mjs",
    "backtest/verify.mjs",
    "backtest/progress.mjs",
    "backtest/evaluate.mjs",
    "backtest/descriptions.mjs",
    "backtest/diagnostics.mjs",
    "pr-review/evidence.mjs",
    "pr-review/skill/SKILL.md",
    "pr-review-fusion/skill/SKILL.md",
    "pr-review-fusion/fusion.mjs",
    "pr-review-fusion/fusion-lib.mjs",
    "lib/common.mjs",
    "pr-review/format.mjs",
    "pr-review/lifecycle.mjs",
    "pr-review/review.mjs",
    "pr-review/contract.md",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.resolve(import.meta.dirname, "..", file), path.join(root, file));
  }
  writeFileSync(
    path.join(root, "runner.mjs"),
    [
      "import { readFileSync, existsSync, appendFileSync } from 'node:fs';",
      "import { setOutput } from './lib/common.mjs';",
      "if (!process.argv[2]) {",
      "  const p = process.env.PI_ACTION_PROMPT;",
      "  if (p.includes('VERDICT') || p.includes('reviewer-a') || process.env.PI_FUSION_MODELS) process.exit(1);",
      "  if (existsSync('../work/in/review-history.json') || existsSync('../work/reviewers.json')) process.exit(1);",
      "  appendFileSync(import.meta.dirname+'/trace','v');",
      "  setOutput('turns','3'); setOutput('model-used',process.env.PI_ACTION_MODEL);",
      "  const first = readFileSync('x.js','utf8')==='1';",
      "  const kind = p.includes('recovery-guidance:') ? {consequence:first?'degradation':'cosmetic'} : {material:first};",
      "  setOutput('result',JSON.stringify({introduced:true,reachable:true,demonstrable:true,actionable:true,...kind,evidence:'x.js:1 shows the changed result on the supported input.'}));",
      "  process.exit(0);",
      "}",
      "const dir = process.env.PI_FUSION_CONTEXT_DIR;",
      "const h = JSON.parse(readFileSync(dir + '/review-history.json'));",
      "if (process.argv[2] !== '--review') process.exit(1);",
      "appendFileSync(import.meta.dirname+'/trace',String(h.round));",
      "if (h.round===2 && !existsSync(import.meta.dirname+'/continue')) process.exit(1);",
      "if (existsSync('test.json') || existsSync('.git') || process.env.GH_TOKEN) process.exit(1);",
      "if (readFileSync('x.js','utf8') !== String(h.round)) process.exit(1);",
      "if (!process.env.PI_ACTION_PROMPT.includes(h.scope + ' scope')) process.exit(1);",
      "const slot = process.env.HOME.split('/').at(-2);",
      "if (slot === 'judge' && process.env.PI_ACTION_MODEL === 'cpa/alternate') { setOutput('result','VERDICT: approve');process.exit(0); }",
      "if (slot === 'judge' && (process.env.PI_ACTION_MODEL !== 'cpa/test-judge' || process.env.PI_ACTION_FALLBACK_MODELS)) process.exit(1);",
      "const scenario = existsSync(import.meta.dirname+'/failure') ? readFileSync(import.meta.dirname+'/failure','utf8') : '';",
      "setOutput('turns', '2');",
      "if (slot === 'judge' && scenario.startsWith('judge')) { setOutput('result','VERDICT: request-changes\\n{');process.exit(0); }",
      "if (slot === 'judge-retry') {",
      "  if (process.env.PI_ACTION_MAX_TURNS !== '23' || !(Number(process.env.PI_ACTION_TIMEOUT_MINUTES) <= 20)) process.exit(1);",
      "  if (scenario === 'judge-flip') {setOutput('result','VERDICT: approve');process.exit(0);}",
      "}",
      "if (h.round === 1 && slot === 'reviewer-a') {",
      "  if (scenario === 'budget') setOutput('turns', '40');",
      "  setOutput('result', 'VERDICT: request-changes\\n{'); process.exit(0);",
      "}",
      "if (slot === 'reviewer-a-retry') {",
      "  if (process.env.PI_ACTION_MAX_TURNS !== '38' || !(Number(process.env.PI_ACTION_TIMEOUT_MINUTES) <= 20)) process.exit(1);",
      "  if (scenario === 'quota') { setOutput('rate-limited','true'); process.exit(0); }",
      "  if (scenario === 'flip') { setOutput('result','VERDICT: approve'); process.exit(0); }",
      "  if (scenario === 'schema') { setOutput('result','VERDICT: request-changes\\n{}'); process.exit(0); }",
      "}",
      'setOutput("result", h.round === 1 ? ' +
        JSON.stringify(answer([bug])) +
        " : " +
        JSON.stringify(answer([], [1])) +
        ");",
    ].join("\n")
  );
  const invoke = (flag, name = "live.json", extra = [], model = "test-judge") =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          path.join(root, "backtest/cli.mjs"),
          "--live",
          "--base",
          base,
          "--sha",
          last,
          "--replay",
          "--judge-model",
          model,
          ...extra,
          flag,
          path.join(cwd, name),
        ],
        {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            PATH: process.env.PATH,
            PI_ACTION_EXTENSION_DIR: root,
            PI_ACTION_CPA_BASE_URL: "https://example.invalid",
            PI_ACTION_CPA_API_KEY: "fixture-only",
          },
        }
      )
    );
  assert.throws(
    () => invoke("--checkpoint"),
    (e) => e.status === 1 && /Fusion failed.*reviewer-a/.test(e.stderr) && !String(e.stderr).includes("fixture-only")
  );
  assert.equal(JSON.parse(readFileSync(path.join(cwd, "live.json"), "utf8")).rows.length, 1);
  writeFileSync(path.join(root, "continue"), "");
  const live = invoke("--resume");
  assert.equal(readFileSync(path.join(root, "trace"), "utf8").match(/1/g).length, 4); // two reviewers, one retry, one judge
  assert.deepEqual(
    live.rows.map((r) => r.retries),
    [1, 0]
  );
  assert.deepEqual(
    live.rows.map((r) => r.judgeUsed),
    ["cpa/test-judge", null]
  );
  assert.deepEqual(live.rows[0].reviewerVerdicts, ["request-changes", "request-changes"]);

  assert.deepEqual(
    live.rows.map((row) => [row.open, row.fixed, row.reviewerTurns]),
    [
      [1, 0, 6],
      [0, 1, 4],
    ]
  );
  const trace = path.join(root, "trace");
  const failure = path.join(root, "failure");
  const capture = ["--save-candidates", "pairs"];
  const replayPair = ["--from-candidates", "pairs"];
  writeFileSync(failure, "judge-flip");
  writeFileSync(trace, "");
  assert.throws(
    () => invoke("--checkpoint", "pair.json", capture),
    (e) => /judge-retry/.test(e.stderr)
  );
  assert.equal(readFileSync(trace, "utf8"), "11111"); // three reviewer attempts and two judge attempts
  writeFileSync(failure, "judge-recover");
  writeFileSync(trace, "");
  const primary = invoke("--resume", "pair.json", capture);
  assert.equal(primary.rows[0].judgeRetries, 1);
  assert.equal(primary.rows[0].reviewerTurns, 0);
  assert.equal(readFileSync(trace, "utf8"), "1122");
  writeFileSync(trace, "");
  const paired = invoke("--checkpoint", "other.json", replayPair, "alternate");
  assert.equal(readFileSync(trace, "utf8"), "1"); // judge only; round two is a unanimous approval
  assert.deepEqual(
    paired.rows.map((r) => r.candidateDigest),
    primary.rows.map((r) => r.candidateDigest)
  );
  assert.deepEqual(
    paired.rows.map((r) => [r.open, r.fixed, r.reviewerTurns]),
    [
      [0, 0, 0],
      [0, 1, 0],
    ]
  );
  assert.equal(paired.frozenHistory, true);
  writeFileSync(trace, "");
  const trial = invoke("--checkpoint", "trial.json", [...replayPair, "--verify-findings"]);
  assert.equal(readFileSync(trace, "utf8"), "vv"); // duplicate merged; prior independently rechecked
  assert.deepEqual(trial.rows.map((r) => r.assessments.map((x) => x.disposition)), [["block"], ["advisory"]]);
  assert.deepEqual(trial.rows.map((r) => r.verdict), ["request-changes", "approve"]);
  assert.deepEqual(trial.rows.map((r) => r.candidateDigest), paired.rows.map((r) => r.candidateDigest));
  assert.throws(() => invoke("--resume", "trial.json", replayPair), (e) => /does not match/.test(e.stderr));
  const policy = [...replayPair, "--verify-findings", "--consequence-policy"];
  assert.throws(() => invoke("--resume", "trial.json", policy), (e) => /does not match/.test(e.stderr));
  const categorized = invoke("--checkpoint", "policy.json", policy);
  assert.equal(categorized.consequencePolicy, true);
  assert.deepEqual(categorized.rows.map((r) => r.assessments[0].disposition), ["advisory", "discard"]);
  assert.deepEqual(categorized.rows.map((r) => r.open), [0, 0]);
  assert.deepEqual(categorized.rows.map((r) => r.candidateDigest), paired.rows.map((r) => r.candidateDigest));
  assert.throws(
    () => invoke("--checkpoint", "bad.json", [...replayPair, "--cap", "7"]),
    (e) => /does not match/.test(e.stderr)
  );
  const gitEngine = (...args) => git("-C", root, ...args);
  gitEngine("init", "-q");
  gitEngine("add", "backtest", "pr-review", "pr-review-fusion", "lib", "runner.mjs");
  gitEngine("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "capture");
  const original = gitEngine("rev-parse", "HEAD");
  const source = path.join(root, "backtest/cli.mjs");
  const before = readFileSync(source, "utf8");
  writeFileSync(source, before + "\n// experiment\n");
  assert.throws(() => invoke("--checkpoint", "changed.json", replayPair), (e) => /does not match/.test(e.stderr));
  const frozen = [...replayPair, "--verify-findings", "--candidate-revision", original];
  assert.equal(invoke("--checkpoint", "old.json", frozen).candidateRevision, original);
  assert.throws(() => invoke("--checkpoint", "wrong.json", [...frozen, "--cap", "7"]), (e) => /does not match/.test(e.stderr));
  writeFileSync(source, before);
  const saved = path.join(cwd, "pairs/1.json");
  const snapshot = JSON.parse(readFileSync(saved, "utf8"));
  snapshot.data.slots[0].result = "VERDICT: approve";
  writeFileSync(saved, JSON.stringify(snapshot));
  assert.throws(
    () => invoke("--checkpoint", "tamper.json", replayPair),
    (e) => /Mismatched candidate/.test(e.stderr)
  );
  for (const reason of ["quota", "flip", "schema", "budget"]) {
    writeFileSync(path.join(root, "failure"), reason);
    writeFileSync(path.join(root, "trace"), "");
    assert.throws(
      () => invoke("--checkpoint", reason + ".json"),
      (e) => e.status === 1 && /Fusion failed/.test(e.stderr)
    );
    assert.equal(readFileSync(path.join(root, "trace"), "utf8"), reason === "budget" ? "11" : "111");
  }
});
