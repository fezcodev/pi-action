#!/usr/bin/env node
// Read-only replay: no apply step, no write token, no current PR body or future comments.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { githubDescriptions } from "./descriptions.mjs";
import { score, simulateDismissal } from "./evaluate.mjs";
import { failure } from "./diagnostics.mjs";
import { progress } from "./progress.mjs";
import { verifyFindings } from "./verify.mjs";
import { historicalContext } from "../pr-review/evidence.mjs";
import { parseGithubOutput } from "../pr-review-fusion/fusion-lib.mjs";
import { assess, checkpoint, isForAction, prepareHistory, priorFindings, publication, scope } from "../pr-review/lifecycle.mjs";
import { parseRoundCap, reviewHistory } from "../pr-review/review.mjs";

const string = { type: "string" };
const { values: args } = parseArgs({
  options: {
    checkout: string,
    repo: string,
    sha: string,
    base: string,
    pr: string,
    replay: { type: "boolean" },
    live: { type: "boolean" },
    "github-descriptions": { type: "boolean" },
    fixture: string,
    scenario: string,
    checkpoint: string,
    resume: string,
    models: string,
    "judge-model": string,
    "save-candidates": string,
    "from-candidates": string,
    "candidate-revision": string,
    "verify-findings": { type: "boolean" },
    "consequence-policy": { type: "boolean" },
    cap: string,
  },
});
const judge = args["judge-model"]?.trim();
if (judge !== undefined && (!judge || !args.live)) throw Error("--judge-model requires --live and a model name");
const verify = args["verify-findings"];
const consequences = args["consequence-policy"];
if (consequences && !verify) throw Error("--consequence-policy requires --verify-findings");
if (verify && (!args.live || !judge || !args["from-candidates"]))
  throw Error("--verify-findings requires --live, --judge-model and --from-candidates");
const fixture = args.fixture ? JSON.parse(readFileSync(args.fixture, "utf8")) : null;
const repo = args.repo ?? fixture?.repo ?? "local/repo";
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error("Expected --repo owner/name");
const cwd = path.resolve(args.checkout ?? ".");
const root = path.resolve(import.meta.dirname, "..");
const cap = parseRoundCap(args.cap);
const git = (...argv) => execFileSync("git", argv, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
function resolve(sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw Error("Use a commit SHA present in --checkout");
  return git("rev-parse", "--verify", `${sha}^{commit}`).trim();
}
const diff = (base, head) => git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, head, "--");
function sequence() {
  if (args.scenario) {
    const scenario = fixture?.scenarios?.[args.scenario];
    if (!scenario || !Array.isArray(scenario.rounds)) throw Error("Unknown fixture scenario");
    return scenario.rounds.map(({ from, ...changes }) => {
      const prior = fixture.rounds[from - 1];
      if (!prior) throw Error("Invalid source round");
      return { ...prior, ...changes };
    });
  }
  if (fixture) return fixture.rounds;
  if (args.pr) {
    if (!args.repo || !/^\d+$/.test(args.pr)) throw Error("Use --repo owner/name --pr NUMBER");
    const commits = execFileSync(
      "gh",
      ["api", "--paginate", `repos/${repo}/pulls/${args.pr}/commits?per_page=100`, "--jq", ".[].sha"],
      { encoding: "utf8" }
    )
      .trim()
      .split("\n");
    if (commits.length >= 250) throw Error("PR commit list may be truncated; use a fixture");
    if (!args.base) args.base = git("rev-parse", `${resolve(commits[0])}^1`).trim();
    if (args.sha) {
      const stop = commits.indexOf(resolve(args.sha));
      if (stop < 0) throw Error("Snapshot is not in the PR");
      commits.splice(stop + 1);
    }
    return (args.replay ? commits : commits.slice(-1)).map((head) => ({ head }));
  }
  if (!args.sha) throw Error("Specify --sha SHA, --fixture FILE or --repo OWNER/REPO --pr NUMBER");
  const head = resolve(args.sha);
  if (!args.replay) return [{ head }];
  const base = resolve(args.base);
  git("merge-base", "--is-ancestor", base, head);
  return git("rev-list", "--first-parent", "--reverse", `${base}..${head}`)
    .trim()
    .split("\n")
    .map((head) => ({ head }));
}

function snapshot(base, head) {
  const names = git("diff", "--no-renames", "--name-status", "-z", base, head, "--").split("\0");
  const files = [];
  for (let i = 0; i + 1 < names.length; i += 2) {
    files.push({ filename: names[i + 1], status: { A: "added", D: "removed" }[names[i]] ?? "modified" });
  }
  const added = git("diff", "--no-renames", "--numstat", "-z", base, head, "--").split("\0").filter(Boolean);
  for (const [i, row] of added.entries()) files[i].additions = Number.parseInt(row, 10) || 0;
  return { files, patch: diff(base, head) };
}

function fusion({ pr, history, files, patch, delta, comments, grade, bundle }) {
  const temp = mkdtempSync(path.join(tmpdir(), "pi-replay-"));
  try {
    const tree = path.join(temp, "tree");
    const work = path.join(temp, "work");
    const input = path.join(work, "in");
    mkdirSync(tree);
    mkdirSync(input, { recursive: true });
    // Isolated export, no .git history, worktree changes, hooks or install scripts.
    const treeTar = execFileSync("git", ["archive", "--format=tar", pr.head_sha], {
      cwd,
      maxBuffer: 256 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", tree], { input: treeTar });
    const write = (name, data) =>
      writeFileSync(path.join(input, name), typeof data === "string" ? data : JSON.stringify(data));
    write("pr.json", pr);
    write("files.json", files);
    write("diff.patch", patch);
    if (delta !== null) write("since-last-review.patch", delta);
    for (const name of ["reviews", "review-comments"]) write(name + ".json", []);
    write(
      "issue-comments.json",
      comments.filter((c) => !isForAction(c.body))
    );
    if (git("ls-tree", pr.base_sha, "--", ".github/pi/review.md").startsWith("100")) {
      write("review-guidance.md", git("show", `${pr.base_sha}:.github/pi/review.md`));
    }
    if (verify) return verifyFindings({ slots: bundle.slots, judge, history, files, input, tree, temp, write, consequences });
    write("review-history.json", history);
    copyFileSync(path.join(root, "pr-review/contract.md"), path.join(input, "contract.md"));
    const output = path.join(temp, "outputs");
    const command = [path.join(root, "pr-review-fusion/fusion.mjs")];
    const archive = path.join(work, "reviewers.json");
    if (bundle?.slots) {
      writeFileSync(archive, JSON.stringify(bundle.slots), { mode: 0o600 });
      command.push("--from-candidates");
    } else if (bundle) command.push("--save-candidates");
    let log;
    try {
      log = execFileSync(process.execPath, command, {
        cwd: tree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: temp,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: path.join(temp, "summary"),
          PI_FUSION_REPO: repo,
          PI_FUSION_PR: String(pr.number),
          PI_FUSION_CONTEXT_DIR: input,
          PI_FUSION_WORK_DIR: work,
          PI_FUSION_MODELS: args.models ?? "claude-opus-5-6 | gpt-6.3-astra, gpt-6.3-astra | claude-opus-5-6",
          PI_FUSION_JUDGE_MODEL: judge ?? "claude-opus-5-6",
          PI_FUSION_JUDGE_FALLBACK_MODELS: judge ? "" : "gpt-6.3-astra",
          PI_FUSION_JUDGE_SKILL: path.join(root, "pr-review-fusion/skill"),
          PI_ACTION_SKILL: path.join(root, "pr-review/skill"),
          PI_ACTION_TOOLS: "read,grep,find,ls",
          PI_ACTION_ON_RATE_LIMIT: "fail",
          PI_ACTION_EXTENSION_DIR: path.resolve(process.env.PI_ACTION_EXTENSION_DIR),
          PI_ACTION_CPA_API_KEY: process.env.PI_ACTION_CPA_API_KEY,
          PI_ACTION_CPA_BASE_URL: process.env.PI_ACTION_CPA_BASE_URL,
        },
      });
    } catch (error) {
      throw failure(work, pr.head_sha, error.status, history, files);
    } finally {
      // Keep good reviewers even if the judge fails. A resumed capture uses only this round's file.
      if (bundle?.save && existsSync(archive)) bundle.save(JSON.parse(readFileSync(archive, "utf8")));
    }
    if (bundle && !bundle.digest) throw Error("Missing candidate snapshot");
    const outputs = parseGithubOutput(readFileSync(output, "utf8"));
    // Grade only after the verifier exits. Neither it nor the reviewers see fixture labels.
    const candidates = path.join(work, "candidates");
    const candidateGrades = {};
    if (grade && existsSync(candidates)) {
      for (const file of readdirSync(candidates).filter((name) => /^reviewer-(?:[a-z]|\d+)\.md$/.test(name))) {
        const { open } = assess(readFileSync(path.join(candidates, file), "utf8"), history, files);
        candidateGrades[file] = score(open, fixture.concepts, grade).grades;
      }
    }
    return {
      result: outputs.result,
      candidateGrades,
      reviewerVerdicts: outputs["reviewer-verdicts"]?.split(","),
      retries: Number(outputs["reviewer-retries"] ?? 0),
      judgeRetries: Number(outputs["judge-retries"] ?? 0),
      models: outputs["model-used"],
      judgeUsed: outputs["judge-model-used"] ?? null,
      repairs: Number(outputs["format-repairs"] ?? 0),
      reviewerTurns: [...log.matchAll(/in (\d+) turn\(s\)/g)].reduce((total, m) => total + Number(m[1]), 0),
    };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function scripted(round, history) {
  if (round.result) return round.result;
  if (!round.script) throw Error("Missing scripted answer");
  const { findings = history.open, fixed = [], step } = round.script;
  return (
    "VERDICT: " + (findings.length ? "request-changes" : "approve") + "\n" + JSON.stringify({ findings, fixed, step })
  );
}

// A synthetic same-head checkpoint, not a model round or a counted publication.
function seedReview(seed, head, base, bot, cap, first) {
  if (!(Date.parse(seed.at) < Date.parse(first.at)) || !seed.findings?.length) throw Error("Invalid seed review");
  const pr = { head_sha: head, base_sha: base, base: "snapshot" };
  const history = prepareHistory(reviewHistory([], head, cap), pr, null, priorFindings(null, []), bot);
  const { files } = snapshot(git("merge-base", base, head).trim(), head);
  const result = scripted({ script: { findings: seed.findings } }, history);
  const { body } = publication({ history, pr, files, result, mode: "verdict", repo });
  return {
    state: "CHANGES_REQUESTED",
    commit_id: head,
    body,
    author_type: "Bot",
    author: bot,
    id: 1,
    submitted_at: seed.at,
  };
}

function replay() {
  if (args["github-descriptions"]) {
    if (!fixture || args.pr || repo !== fixture.repo) throw Error("Use --github-descriptions with a matching fixture");
    fixture.descriptions = githubDescriptions(repo, fixture.pr);
  }
  const rounds = sequence();
  if (!rounds.length) throw Error("Empty replay");
  const base = resolve(args.base ?? fixture?.base ?? git("rev-parse", `${resolve(rounds[0].head)}^1`).trim());
  const bot = "replay[bot]";
  const heads = rounds.map((round) => resolve(round.head));
  const mode = args.live ? "live" : fixture ? "scripted" : "preview";
  const { reviews, rows, save, candidates } = progress(args, {
    repo,
    base,
    heads,
    cap,
    mode,
    fixture,
    scenario: args.scenario,
    models: args.models,
    judge,
    pr: args.pr,
  });
  const seed = args.scenario && fixture?.scenarios?.[args.scenario]?.seed;
  if (seed && !reviews.length) reviews.push(seedReview(seed, heads[0], base, bot, cap, rounds[0]));
  if (rows.some((r) => r.failures?.length)) process.exitCode = 1;
  for (const round of rounds.slice(rows.length)) {
    const head = heads[rows.length];
    const start = Date.now();
    const bundle = candidates?.round(rows.length, head, reviews);
    // Compare counterfactual decisions on the original baseline, not a new chain of judge outputs.
    const baseline = bundle?.reviews ?? reviews;
    const previous = checkpoint(baseline, bot);
    const simulation = round.dismiss && simulateDismissal(previous?.open ?? [], fixture.concepts, round.dismiss);
    const context = simulation?.comment
      ? { ...round, comments: [...(round.comments ?? []), simulation.comment] }
      : round;
    const { comments, ...evidence } = historicalContext(fixture, context, head);
    const pr = {
      head_sha: head,
      base_sha: base,
      base: "snapshot",
      number: Number(args.pr ?? fixture?.pr ?? 1),
      ...evidence,
    };
    const { files, patch } = snapshot(git("merge-base", base, head).trim(), head);
    const prior = priorFindings(previous, comments, (login) => fixture?.maintainers?.includes(login));
    const history = prepareHistory(reviewHistory(baseline, head, cap), pr, previous, prior, bot);
    const last = history.last_reviewed_sha;
    const delta = last && git("merge-base", last, head).trim() === last ? diff(last, head) : null;
    history.since_last_review = delta === null ? null : "since-last-review.patch";
    history.scope = scope(history);
    const row = {
      head,
      descriptionAt: pr.description_at ?? null,
      checks: pr.checks,
      accepted: prior.accepted.length,
      scope: history.scope,
      files: files.length,
      patchBytes: Buffer.byteLength(delta ?? patch),
    };
    if (verify) {
      const trial = fusion({ pr, history, files, patch, delta, comments, bundle });
      const { grades, failures } = score(trial.findings, fixture?.concepts, round.grade);
      if (simulation && !prior.accepted.includes(simulation.comment?.id)) failures.push("dismissal not exercised");
      if (failures.length) {
        row.failures = failures;
        process.exitCode = 1;
      }
      Object.assign(row, trial, { grades, candidateDigest: bundle.digest, reusedCandidates: true });
    } else if (args.live || fixture) {
      const {
        result,
        models,
        judgeUsed,
        reviewerTurns,
        repairs,
        retries,
        judgeRetries,
        reviewerVerdicts,
        candidateGrades,
      } = args.live ? fusion({ pr, history, files, patch, delta, comments, grade: round.grade, bundle }) : round;
      const answer = args.live ? result : scripted(round, history);
      const plan = publication({ history, pr, files, result: answer, mode: "verdict", repo, delta: delta ?? "" });
      const state = plan.event === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED";
      const data = {
        state,
        commit_id: head,
        body: plan.body,
        author_type: "Bot",
        author: bot,
        id: reviews.length + 1,
        submitted_at: round.at ?? new Date(rows.length * 1000).toISOString(),
      };
      if (!candidates?.frozen) {
        if (plan.reuse) reviews.at(-1).body = plan.body;
        else reviews.push(data);
      }
      Object.assign(row, {
        models,
        judgeUsed,
        reviewerTurns,
        repairs,
        retries,
        judgeRetries,
        candidateDigest: bundle?.digest,
        reusedCandidates: Boolean(bundle?.slots),
        reviewerVerdicts,
        candidateGrades,
        verdict: plan.verdict,
        publish: !plan.reuse,
        open: plan.state.open.length,
        fixed: plan.fixed.length,
        resolutions: plan.fixed,
        dismissed: prior.dismissed.length,
        findings: plan.state.open,
        deferred: plan.deferred,
        lines: [plan.state.first, plan.lines],
        grown: plan.state.grown,
        step: Boolean(plan.state.step),
      });
      const rules = args.live ? round.grade : round.scriptGrade ?? round.grade;
      const { grades, failures } = score(row.findings, fixture?.concepts, rules);
      row.grades = grades;
      if (!args.live) {
        for (const [key, value] of Object.entries(round.expect ?? {})) if (row[key] !== value) failures.push(key);
      }
      if (simulation) {
        const { comment, ...decision } = simulation;
        if (comment)
          decision.status = prior.dismissed.some((f) => f.comment === comment.id && f.id === decision.id)
            ? "accepted"
            : "rejected";
        row.simulation = { ...decision, remaining: prior.open.map((f) => f.id) };
        if (decision.status !== "accepted") failures.push("dismissal not exercised: " + decision.status);
      }
      if (failures.length) {
        row.failures = failures;
        process.exitCode = 1;
      }
    }
    rows.push({ ...row, ms: Date.now() - start });
    save();
  }
  console.log(
    JSON.stringify(
      {
        repo,
        base,
        mode,
        frozenHistory: Boolean(candidates?.frozen),
        scenario: args.scenario ?? null,
        descriptions: args["github-descriptions"] ? "github" : fixture?.descriptions ? "fixture" : "none",
        omitted: [
          "future reviews",
          "live conversation",
          "original push boundaries",
          ...(fixture?.descriptions ? [] : ["PR description"]),
        ],
        seeded: Boolean(seed),
        publications: verify ? undefined : rows.filter((r) => r.publish).length,
        verificationOnly: verify,
        consequencePolicy: consequences,
        candidateRevision: args["candidate-revision"],
        rows,
      },
      null,
      2
    )
  );
}
try {
  if (
    args.live &&
    !["PI_ACTION_EXTENSION_DIR", "PI_ACTION_CPA_API_KEY", "PI_ACTION_CPA_BASE_URL"].every((k) => process.env[k])
  ) {
    throw Error("Live fusion requires the installed provider directory and gateway configuration");
  }
  replay();
} catch (error) {
  console.error(error.cmd ? "Replay subprocess failed" : error.message);
  process.exitCode = 1;
}
