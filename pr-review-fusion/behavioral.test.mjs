import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { publication } from "../pr-review/lifecycle.mjs";
import { parseGithubOutput } from "./fusion-lib.mjs";
import { borrowTurn, releaseTurns, withTurnPool } from "../lib/turn-pool.mjs";
import { planReview, Quota, reviewBehaviors } from "./behavioral.mjs";

const history = { scope: "full", open: [], dismissed: [], next: 1, round: 1 };
const files = [{ filename: "x.js", additions: 1, deletions: 0, patch: "+await refresh()" }];
const limits = { turns: 40, minutes: 20 };
const options = { files, history, limits, judgeTurns: 25, maxAdvisories: 1, slots: ["alpha", "beta"],
  judge: "judge", contextDir: "ctx", slotContext: i => `ctx-${i}` };
const claim = line => ({ path: "x.js", line, title: `Update ${line}`, trigger: "Refresh twice", expected: "New value",
  actual: "Stale value", uncertainty: "" });
const coverage = [{ path: "x.js", behavior: "Checked updates" }];
const decision = (ids, consequence = "degradation") => ({ ids, consequence, introduced: true, reachable: true,
  demonstrable: true, actionable: true, evidence: "x.js:1 the first refresh can complete last.",
  title: "Late refresh overwrites edits", impact: "Work is lost.", fix: "Ignore stale updates." });
const reply = (model, body) => ({ model, turns: 1, text: JSON.stringify({ complete: true, ...body }) });
const publish = (report, extra = {}) => publication({ ...report, history, files, pr: { head_sha: "sha" },
  mode: "verdict", repo: "test/repo", model: "alpha", ...extra });

test("small edits get cheaper budgets; removed reliability paths and incomplete patches escalate", () => {
  const plan = patch => planReview([{ ...files[0], patch }], limits, 25);
  assert.equal(plan("+return 0").tier, "small");
  assert.equal(plan("-abort()").tier, "standard");
  assert.match(plan("-abort()").objectives, /cancellation/);
  assert.equal(plan(null).tier, "large");
  assert.equal(plan("+await retry(restore(error))").tier, "large");
  assert.equal(planReview(files, { ...limits, turns: 2 }, 3).discovery, 2);
  assert.equal(planReview(files, limits, 3).verification, 3);
  assert.throws(() => planReview(files, limits, 0));
});

test("no judge on clean coverage; a failed or incomplete slot cannot be outvoted", async () => {
  const clean = ({ name, slot }) => {
    assert.match(name, /^discovery/);
    return reply(slot, { coverage, claims: [] });
  };
  const review = await reviewBehaviors({ ...options, ask: clean });
  assert.equal(review.stats.batches, 0);
  assert.equal(publish(review).event, "APPROVE");
  for (const bad of [{ complete: false }, { coverage: [] }, { claims: [{ ...claim(1), path: "other" }] }]) {
    await assert.rejects(reviewBehaviors({ ...options, ask: p => p.slot === "alpha" ? clean(p) :
      reply(p.slot, { coverage, claims: [], ...bad }) }));
  }
  await assert.rejects(reviewBehaviors({ ...options, ask: p => {
    if (p.slot === "alpha") throw new Quota();
    return clean(p);
  } }), Quota);
});

test("batching runs in parallel under one judge budget; lone blockers survive and unsupported notes stay private", async () => {
  let active = 0, peak = 0, budget = 0;
  const ask = async ({ slot, name, turns, prompt, noTools }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: (slot === "alpha" ? [1, 2, 3] : [4]).map(claim) });
    budget += turns;
    assert.doesNotMatch(prompt, /alpha|beta/);
    assert.notEqual(name, "copy");
    if (name === "group") {
      assert.equal(noTools, true);
      assert.equal(turns, 1);
      return reply(slot, { groups: [[0], [1], [2, 3]] });
    }
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return reply(slot, { decisions: name === "verify-1" ? [decision([0], "data-loss"), decision([2, 3])] : [decision([1])] });
  };
  const report = await reviewBehaviors({ ...options, maxAdvisories: 2, ask });
  assert.equal(budget, 16);
  assert.equal(peak, 2);
  assert.equal(report.stats.mechanisms, 3);
  assert.deepEqual(report.advisories.map(n => n.line), [3]);
  const post = publish(report);
  assert.equal(post.event, "REQUEST_CHANGES");
  assert.equal(post.state.open.length, 1);
  assert.match(post.visible, /Non-blocking/);
  assert.equal(post.state.open[0].cause, decision([0]).evidence);
  assert.equal(post.state.open[0].fix, "Ignore stale updates.");
  assert.equal(report.advisories[0].text, "Work is lost. Ignore stale updates.");
});

test("local dedup verifies once, counts actual fallback models, and never turns notes into blockers", async () => {
  for (const [same, cap, expected] of [[false, 1, 1], [true, 1, 0], [false, 0, 0]]) {
    const report = await reviewBehaviors({ ...options, maxAdvisories: cap, ask: ({ name, slot }) => {
      if (slot !== "judge") return reply(same ? "alpha" : slot, { coverage, claims: [claim(1), claim(1)] });
      assert.equal(name, "verify-1");
      return reply(slot, { decisions: [decision([0])] });
    } });
    assert.equal(report.advisories.length, expected);
    assert.equal(publish(report).event, "APPROVE");
    assert.doesNotMatch(publish(report, { partial: true }).visible, /Non-blocking/);
    assert.doesNotMatch(publish(report, { history: { ...history, previous: { open: [] } } }).visible, /Non-blocking/);
    assert.throws(() => publish(report, { advisories: [{ path: "elsewhere", line: 1, text: "oops" }] }));
  }
});

test("a tight budget uses one joint pass, not two independent checks of the same issue", async () => {
  const report = await reviewBehaviors({ ...options, judgeTurns: 12, ask: ({ slot, name, turns }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: [claim(slot === "alpha" ? 1 : 2)] });
    assert.equal(name, "verify-1");
    assert.equal(turns, 12);
    return reply(slot, { decisions: [decision([0, 1])] });
  } });
  assert.equal(report.advisories.length, 1);
  assert.equal(report.stats.mechanisms, 1);
});

test("a verifier can split a bad grouping, but cannot lose, repeat or invent hypotheses", async () => {
  const run = decisions => reviewBehaviors({ ...options, ask: ({ slot, name }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: [claim(1), claim(2)] });
    return reply(slot, name === "group" ? { groups: [[0, 1]] } : { decisions });
  } });
  for (const ids of [[], [[0]], [[1], [1]], [[0, 1, 2]]]) await assert.rejects(run(ids.map(ids => decision(ids))));
  const block = await run([decision([0, 1], "data-loss")]);
  assert.equal(publish(block).event, "REQUEST_CHANGES");
  const report = await run([decision([0]), decision([1])]);
  assert.equal(report.stats.mechanisms, 2);
  assert.equal(report.advisories.length, 1);
});

test("missing third-party source is not a coverage gap; a continuation preserves all first-pass claims", async () => {
  const calls = [];
  const report = await reviewBehaviors({ ...options, limits: { turns: 8, minutes: 1 }, ask: p => {
    calls.push(p.name);
    if (p.name === "discovery-1") {
      assert.match(p.prompt, /limitations, not skipped hunks/);
      return { ...reply(p.slot, { complete: false, coverage, claims: [claim(1)] }), turns: 5 };
    }
    if (p.name === "discovery-1-finish") {
      assert.equal(p.turns, 3);
      assert.equal(p.continueModel, "alpha");
      assert.ok(p.minutes <= 1);
      assert.match(p.prompt, /Checked updates/);
      return reply(p.slot, { coverage, claims: [] });
    }
    if (p.name === "discovery-2") return reply(p.slot, { coverage: [...coverage, { path: "caller.js", behavior: "Caller checked" }],
      limitations: ["No external source"], claims: [] });
    if (p.name === "verify-1") {
      assert.match(p.prompt, /Update 1/);
      return reply(p.slot, { decisions: [decision([0], "workflow-failure")] });
    }
    assert.fail("Unexpected call: " + p.name);
  } });
  assert.equal(calls.length, 4);
  assert.equal(report.stats.discoveryTurns, 7);
  assert.equal(publish(report).event, "REQUEST_CHANGES");
  assert.deepEqual(report.reviewers[1].limitations, ["No external source"]);
});

test("retry only missing or contradictory ids and never let model copy override a blocker", async () => {
  const run = correction => reviewBehaviors({ ...options, judgeTurns: 10, ask: ({ slot, name, prompt, turns }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: [claim(1), claim(2), claim(3)] });
    if (name === "verify-1") {
      assert.doesNotMatch(prompt, /unique-lowercase-slug/);
      return { ...reply(slot, { decisions: [{ ...decision([0], "silent-failure"), path: "other", line: 100 },
        { ...decision([1], "none"), reachable: false }] }), turns: 5 };
    }
    assert.equal(name, "verify-correction");
    assert.equal(turns, 5);
    assert.match(prompt, /Update 2/);
    assert.match(prompt, /Update 3/);
    assert.doesNotMatch(prompt, /Update 1/);
    return reply(slot, { decisions: correction });
  } });
  await assert.rejects(run([decision([1], "none"), decision([2])]), /Contradictory/);
  await assert.rejects(run([decision([1])]), /Missing verification/);
  await assert.rejects(run([decision([0, 1, 2])]), /Invalid verification coverage/);
  const report = await run([{ ...decision([1], "none"), demonstrable: false }, decision([2], "cosmetic")]);
  const [item] = publish(report).state.open;
  assert.equal(item.path, "x.js");
  assert.equal(item.line, 1);
  assert.equal(report.stats.corrected, 2);
  assert.equal(report.stats.judgeTurns, 6);
});

test("correcting evidence cannot demote a verified blocker", async () => {
  const run = correction => reviewBehaviors({ ...options, ask: ({ slot, name }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: [claim(1)] });
    if (name === "verify-1") return reply(slot, { decisions: [{ ...decision([0], "data-loss"), fix: "" }] });
    assert.equal(name, "verify-correction");
    return reply(slot, { decisions: [correction] });
  } });
  await assert.rejects(run(decision([0], "cosmetic")), /Changed confirmed decision/);
  assert.equal(publish(await run(decision([0], "data-loss"))).event, "REQUEST_CHANGES");
});

test("a slow verifier can spend only a completed sibling's unused turns", async () => {
  const report = await reviewBehaviors({ ...options, ask: async ({ slot, name, turnPool, turns }) => {
    if (slot !== "judge") return reply(slot, { coverage, claims: [claim(1), claim(2)] });
    if (name === "group") return reply(slot, { groups: [[0], [1]] });
    if (name === "verify-1") return { ...reply(slot, { decisions: [decision([0])] }), turns: turns - 2 };
    assert.equal(borrowTurn(turnPool), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(borrowTurn(turnPool), true);
    assert.equal(borrowTurn(turnPool), true);
    assert.equal(borrowTurn(turnPool), false);
    return { ...reply(slot, { decisions: [decision([1])] }), turns: turns + 2 };
  } });
  assert.equal(report.stats.judgeTurns, 16);
  assert.equal(report.stats.borrowed, 2);
});

test("exhausted budgets never restart discovery or convert an incomplete verification to approval", async () => {
  let extra = 0;
  await assert.rejects(reviewBehaviors({ ...options, ask: p => {
    if (p.name.endsWith("-finish")) extra++;
    return { ...reply(p.slot, { complete: false, coverage, claims: [] }), turns: p.turns };
  } }), /Incomplete discovery/);
  await assert.rejects(reviewBehaviors({ ...options, judgeTurns: 3, ask: p => {
    if (p.slot !== "judge") return reply(p.slot, { coverage, claims: [claim(1)] });
    if (p.name !== "verify-1") extra++;
    return { ...reply(p.slot, { decisions: [] }), turns: p.turns };
  } }), /Missing verification decision/);
  assert.equal(extra, 0);
});

test("never turn malformed, conflicting or unfinished decisions into approval", async () => {
  const valid = JSON.stringify({ complete: true, decisions: [decision([0], "data-loss")] });
  for (const text of [valid.slice(0, -2), valid + "\n" + valid, valid.replace('"complete":true', '"complete":false')]) {
    let calls = 0;
    await assert.rejects(reviewBehaviors({ ...options, ask: ({ slot }) => {
      if (slot !== "judge") return reply(slot, { coverage, claims: [claim(1)] });
      calls++;
      return { text, model: slot, turns: 2 };
    } }));
    assert.equal(calls, 1);
  }
});

test("action entrypoint + real runner: private investigations, shared turns and deterministic publication", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-behavior-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = path.join(dir, "work/in");
  const provider = path.join(dir, "node_modules/@hank-warren/pi-cliproxyapi-provider");
  mkdirSync(ctx, { recursive: true });
  mkdirSync(provider, { recursive: true });
  writeFileSync(path.join(provider, "index.ts"), "");
  writeFileSync(path.join(ctx, "review-history.json"), JSON.stringify(history));
  writeFileSync(path.join(ctx, "files.json"), JSON.stringify(files));
  writeFileSync(path.join(ctx, "diff.patch"), files[0].patch);
  writeFileSync(path.join(dir, "offline.mjs"), `globalThis.fetch=async()=>Response.json({data:[{id:'alpha'},{id:'beta'}]});`);
  writeFileSync(path.join(dir, "pi"), `#!${process.execPath}
const args=process.argv.slice(2);
if (args.includes('--list-models')) process.exit(0);
const prompt=args.at(-1), group=prompt.startsWith('Partition');
if (process.env.SIM_QUOTA && process.env.PI_MODEL_ID==='alpha' && prompt.includes('private discovery')) {
  console.log(JSON.stringify({type:'turn_start'}));
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'rate limit reached'}}));
  process.exit(0);
}
if (process.env.SIM_JUDGE_QUOTA && process.env.PI_MODEL_ID==='alpha' && !prompt.includes('private discovery')) {
  console.log(JSON.stringify({type:'turn_start'}));
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'rate limit reached'}}));
  process.exit(0);
}
if (process.env.SIM_FOLLOWUP && prompt.includes('mandatory response format')) {
  for(const event of [{type:'turn_start'},{type:'message_end',message:{role:'assistant',content:'VERDICT: approve'}},{type:'agent_end'}]) console.log(JSON.stringify(event));
  process.exit(0);
}
if (args.includes('--skill') || prompt.includes('mandatory response format') || group!==args.includes('--no-tools') || group===args.includes('--tools')) process.exit(2);
const claim=${JSON.stringify(claim(1))};
claim.line=process.env.SIM_QUOTA ? (process.env.HOME.includes('discovery-1') ? 1 : 2) : (process.env.PI_MODEL_ID==='alpha'?1:2);
if (process.env.EXTRA_TURN) {
  console.log(JSON.stringify({type:'turn_start'}));
  setTimeout(() => {}, 250);
}
const body=group ? {groups:[[0,1]]} : prompt.includes('private discovery') ? {coverage:${JSON.stringify(coverage)},claims:[claim]} : {decisions:[${JSON.stringify(decision([0, 1]))}]};
const text=JSON.stringify({complete:true,...body});
for(const event of [{type:'turn_start'},{type:'message_end',message:{role:'assistant',content:text}},{type:'agent_end'}]) console.log(JSON.stringify(event));
`, { mode: 0o755 });
  const out = path.join(dir, "out");
  const invoke = (env, ...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, "fusion.mjs"), ...args], {
    cwd: dir, encoding: "utf8", env: { PATH: dir, HOME: dir, NODE_OPTIONS: `--import=${dir}/offline.mjs`,
      GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: path.join(dir, "summary"), PI_FUSION_REPO: "test/repo", PI_FUSION_PR: "1",
      PI_FUSION_CONTEXT_DIR: ctx, PI_FUSION_WORK_DIR: path.join(dir, "work"), PI_FUSION_MODELS: "alpha,beta",
      PI_FUSION_STRATEGY: "behavioral", PI_ACTION_EXTENSION_DIR: dir, PI_ACTION_CPA_API_KEY: "offline-fixture",
      PI_ACTION_CPA_BASE_URL: "https://example.invalid/v1", PI_ACTION_TOOLS: "read", TOOLS: "read", ...env },
  });
  for (const env of [{ PI_FUSION_STRATEGY: "typo" }, { TOOLS: "read,bash" }, { PI_FUSION_MAX_ADVISORIES: "3" }])
    assert.equal(invoke(env, "--validate").status, 1);
  const run = invoke({});
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const outputs = parseGithubOutput(readFileSync(out, "utf8"));
  assert.equal(outputs["rate-limited"], "false");
  assert.equal(outputs["models-used"], "alpha,beta");
  const post = publish({ result: outputs.result, advisories: JSON.parse(outputs.advisories) });
  assert.equal(post.event, "APPROVE");
  assert.match(post.visible, /Ignore stale updates/);
  assert.match(readFileSync(path.join(dir, "summary"), "utf8"), /2 discovery \+ 2 verification/);

  await withTurnPool(2, async pool => {
    const use = donate => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "../runner.mjs"),
      "--behavioral", "--turn-pool", pool], { cwd: dir, encoding: "utf8", env: {
      PATH: dir, HOME: dir, NODE_OPTIONS: "--import=" + dir + "/offline.mjs", RUNNER_TEMP: dir,
      PI_ACTION_EXTENSION_DIR: dir, GITHUB_OUTPUT: out, PI_ACTION_CPA_API_KEY: "offline-fixture",
      PI_ACTION_CPA_BASE_URL: "https://example.invalid/v1", PI_ACTION_TOOLS: "read", PI_ACTION_MODEL: "alpha",
      PI_ACTION_MAX_TURNS: "1", PI_ACTION_PROMPT: "Check.", EXTRA_TURN: "yes" } });
      child.on("error", reject);
      child.stdout.on("data", chunk => {
        if (donate && chunk.toString().includes("checking for spare verifier turns")) releaseTurns(pool, 1, 0);
      });
      child.on("close", resolve);
    });
    assert.equal(await use(true), 0);
    const spent = parseGithubOutput(readFileSync(out, "utf8"));
    assert.equal(spent["borrowed-turns"], "1");
    assert.equal(spent.turns, "2");
    assert.ok(Number(spent["pool-wait-ms"]) < 10000);
    assert.equal(await use(false), 1);
  });

  const again = env => {
    writeFileSync(out, "");
    const run = invoke(env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return parseGithubOutput(readFileSync(out, "utf8"));
  };
  const quota = { SIM_QUOTA: "yes", PI_FUSION_MODELS: "alpha|beta,beta" };
  const fallback = again(quota);
  assert.equal(fallback["models-used"], "beta,beta");
  assert.equal(fallback.advisories, "[]");
  assert.match(readFileSync(path.join(dir, "summary"), "utf8"), /3 discovery \+ 2 verification/);
  const skipped = again({ ...quota, PI_ACTION_MAX_TURNS: "1" });
  assert.equal(skipped["rate-limited"], "true");
  assert.equal(skipped.result, undefined);

  const judgeFallback = again({
    SIM_JUDGE_QUOTA: "yes",
    PI_FUSION_JUDGE_MODEL: "alpha",
    PI_FUSION_JUDGE_FALLBACK_MODELS: "beta",
  });
  assert.equal(judgeFallback["rate-limited"], "false");
  assert.equal(judgeFallback["judge-model-used"], "cpa/beta");
  assert.equal(JSON.parse(judgeFallback.advisories).length, 1);

  writeFileSync(path.join(ctx, "review-history.json"), JSON.stringify({ ...history, previous: { open: [] } }));
  const followup = again({ SIM_FOLLOWUP: "yes" });
  assert.equal(followup.result, "VERDICT: approve");
  assert.equal(followup.advisories, undefined);
});

test("decodeReport accepts a single fenced JSON object after prose but rejects multiple or conflicting objects", async () => {
  const { decodeReport } = await import("../pr-review/format.mjs");
  const clean = 'No functional discrepancies found.\n\n```json\n{"complete":true,"coverage":[{"path":"a.py","behavior":"ok"}],"claims":[]}\n```';
  assert.deepEqual(decodeReport(clean), { complete: true, coverage: [{ path: "a.py", behavior: "ok" }], claims: [] });
  assert.throws(() => decodeReport('{"complete":false}\n```json\n{"complete":true}\n```'));
  assert.throws(() => decodeReport('```json\n{"a":1}\n```\n```json\n{"a":2}\n```'));
});
