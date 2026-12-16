#!/usr/bin/env node
/**
 * Parallel multi-model PR review orchestrator + skeptical verifier synthesizer.
 *
 * Spawns one isolated `runner.mjs` process per configured reviewer model (separate
 * HOME, RUNNER_TEMP, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and reordered diff.patch
 * for slots >= 1 so reviewers never collide on cache/transcripts or anchor on the
 * same first file). Short-circuits when all surviving reviewers approve cleanly or
 * only one reviewer survives; otherwise runs an anonymized skeptical verifier judge
 * pass and emits standard `result`, `model-used`, `rate-limited` outputs for
 * `pr-review/apply.mjs`.
 */

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { env, fail, setOutput, summary, warn } from "../lib/common.mjs";
import { decodeReport } from "../pr-review/format.mjs";
import { HISTORY_FILE, parseResult } from '../pr-review/review.mjs';
import { assess } from '../pr-review/lifecycle.mjs';
import {
  decideFusionOutcome,
  formatModelLabel,
  normalizeGatewayModel,
  parseGithubOutput,
  parseModels,
  parseModelSlots,
  reorderDiffFiles,
  reviewerLimits,
  slotLabel,
  stripProviderPrefix,
} from "./fusion-lib.mjs";

const TITLE = "pi-pr-review-fusion";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.resolve(__dirname, "..", "runner.mjs");

const strategy = env("PI_FUSION_STRATEGY", "classic");
const maxAdvisories = env("PI_FUSION_MAX_ADVISORIES", "2");
let modelSlots;
let judgeModel;
let judgeFallbacks;
try {
  if (!["classic", "behavioral"].includes(strategy)) throw Error("strategy must be classic or behavioral");
  if (!/^[012]$/.test(maxAdvisories)) throw Error("max-advisories must be 0, 1 or 2");
  if (strategy === "behavioral") {
    const tools = env(process.argv.includes("--validate") ? "TOOLS" : "PI_ACTION_TOOLS").split(",").map(t => t.trim());
    if (!tools.includes("read") || tools.some(t => !["read", "grep", "find", "ls"].includes(t)))
      throw Error("Behavioral reviews require read and only support read,grep,find,ls");
    if (process.argv.includes("--from-candidates") || process.argv.includes("--save-candidates"))
      throw Error("Classic candidate archives do not support behavioral discovery");
  }
  modelSlots = parseModelSlots(process.env.PI_FUSION_MODELS, "models");
  judgeModel = normalizeGatewayModel(env("PI_FUSION_JUDGE_MODEL") || modelSlots[0].model, "judge-model");
  judgeFallbacks = parseModels(process.env.PI_FUSION_JUDGE_FALLBACK_MODELS, "judge-fallback-models", {
    required: false,
  });
} catch (error) {
  fail(TITLE, error.message);
}

if (process.argv.includes("--validate")) {
  process.exit(0);
}

const repo = env("PI_FUSION_REPO");
const prNumber = env("PI_FUSION_PR");
const mode = env("PI_FUSION_MODE", "verdict");
const contextDir = env("PI_FUSION_CONTEXT_DIR");
const workDir = env("PI_FUSION_WORK_DIR");
const reviewerSkill = env("PI_ACTION_SKILL");
const judgeSkill = env("PI_FUSION_JUDGE_SKILL");
const reviewerThinking = env("PI_ACTION_THINKING", "medium");
const judgeThinking = env("PI_FUSION_JUDGE_THINKING", "medium");
const limits = reviewerLimits(process.env.PI_ACTION_MAX_TURNS, process.env.PI_ACTION_TIMEOUT_MINUTES);
const judgeMaxTurns = env("PI_FUSION_JUDGE_MAX_TURNS", "25");
const onRateLimit = env("PI_ACTION_ON_RATE_LIMIT", "skip").toLowerCase();

if (!repo || !prNumber || !contextDir || !workDir) {
  fail(TITLE, "PI_FUSION_REPO, PI_FUSION_PR, PI_FUSION_CONTEXT_DIR and PI_FUSION_WORK_DIR are required.");
}

// Kept outside workDir and populated only after the judge exits so model-named transcript
// filenames never sit beside the anonymized candidates directory during synthesis.
const transcriptsDir = path.join(path.dirname(workDir), "pi-pr-review-fusion-transcripts");
rmSync(transcriptsDir, { recursive: true, force: true });
mkdirSync(transcriptsDir, { recursive: true, mode: 0o700 });
setOutput("transcripts-dir", transcriptsDir);

const history = JSON.parse(readFileSync(path.join(contextDir, HISTORY_FILE), 'utf8'));
const files = JSON.parse(readFileSync(path.join(contextDir, 'files.json'), 'utf8'));
const patch = history.since_last_review || 'diff.patch';
let formatRepairs = 0;
let reviewerRetries = 0;
const pendingTranscripts = [];
let transcriptsFlushed = false;
function flushTranscripts() {
  if (transcriptsFlushed) return;
  transcriptsFlushed = true;
  for (const { src, destName } of pendingTranscripts) {
    if (existsSync(src)) copyFileSync(src, path.join(transcriptsDir, `${destName}.jsonl`));
  }
}
process.on("exit", flushTranscripts);

/** Build a per-slot context copy with reordered diff.patch when seed > 0. */
function prepareSlotContext(slotDir, seed) {
  if (seed <= 0) return contextDir;
  const diffPath = path.join(contextDir, patch);
  const diffText = existsSync(diffPath) ? readFileSync(diffPath, "utf8") : "";
  const reordered = reorderDiffFiles(diffText, seed);
  if (reordered === diffText) return contextDir;
  const slotIn = path.join(slotDir, "in");
  mkdirSync(slotIn, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(contextDir)) {
    if (name === patch) continue;
    copyFileSync(path.join(contextDir, name), path.join(slotIn, name));
  }
  writeFileSync(path.join(slotIn, patch), reordered, "utf8");
  return slotIn;
}

/** Spawn one isolated runner.mjs child process and capture its outputs and transcript. */
function runSlot({ name, transcriptName, envOverrides, flags = ["--review"] }) {
  const slotDir = path.join(workDir, "runs", name);
  const slotHome = path.join(slotDir, "home");
  const slotTemp = path.join(slotDir, "tmp");
  const outputFile = path.join(slotDir, "github-output.txt");
  const summaryFile = path.join(slotDir, "step-summary.md");
  mkdirSync(slotHome, { recursive: true, mode: 0o700 });
  mkdirSync(slotTemp, { recursive: true, mode: 0o700 });
  writeFileSync(outputFile, "", { mode: 0o600 });
  writeFileSync(summaryFile, "", { mode: 0o600 });

  const childEnv = {
    ...process.env,
    ...envOverrides,
    HOME: slotHome,
    RUNNER_TEMP: slotTemp,
    TMPDIR: slotTemp,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    // Always skip inside individual slots so we can distinguish quota from hard failures.
    PI_ACTION_ON_RATE_LIMIT: "skip",
  };

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER_PATH, ...flags], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      const outputs = existsSync(outputFile) ? parseGithubOutput(readFileSync(outputFile, "utf8")) : {};
      if (outputs["format-repair"] === "true") {
        setOutput("format-repairs", String(++formatRepairs));
        summary(`Formatting recovery attempted for ${name}.`);
      }
      if (outputs.transcript && existsSync(outputs.transcript)) {
        pendingTranscripts.push({ src: outputs.transcript, destName: transcriptName });
      }
      resolve({ code: code ?? 1, stdout, stderr, outputs });
    });
    child.on("error", (error) => {
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}`, outputs: {} });
    });
  });
}

const guardedSecrets = [env("PI_ACTION_CPA_API_KEY"), env("PI_ACTION_GH_TOKEN")].filter((value) => value.length >= 8);
const redact = (text) => guardedSecrets.reduce((out, secret) => out.replaceAll(secret, "[REDACTED]"), String(text ?? ""));

function extractFailureDetail(runResult) {
  const lines = redact(`${runResult.stdout}\n${runResult.stderr}`)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const errorLine = lines.find((line) => line.startsWith("::error "));
  if (errorLine) return errorLine.replace(/^::error[^:]*::/, "").slice(0, 300);
  return (lines.slice(-2).join(" ") || `exit ${runResult.code}`).slice(0, 300);
}

// ---------------------------------------------------------------------------
// Phase 1: Parallel independent reviews
// ---------------------------------------------------------------------------

// Retry only a malformed decision, never an execution failure or quota skip.
async function runDecision(name, transcriptName, envOverrides) {
  const judge = name === "judge";
  const deadline = Date.now() + limits.minutes * 60000;
  const budget = judge ? Number.parseInt(judgeMaxTurns || "25", 10) : limits.turns;
  let turns = 0;
  let canRetryApproval = false;
  const run = { requestedModel: envOverrides.PI_ACTION_MODEL, status: "failed", result: "", verdict: "", error: "" };
  for (let attempt = 0; attempt <= 1; attempt++) {
    const remaining = budget - turns;
    const minutes = (deadline - Date.now()) / 60000;
    if (attempt) {
      if (!(remaining > 0 && minutes > 0)) break;
      if (judge) setOutput("judge-retries", "1");
      else setOutput("reviewer-retries", String(++reviewerRetries));
      summary(name + ": retrying an invalid response once within the remaining budget.");
    }
    const suffix = attempt ? "-retry" : "";
    const res = await runSlot({
      name: name + suffix,
      transcriptName: transcriptName + suffix,
      envOverrides: {
        ...envOverrides,
        PI_ACTION_PROMPT_FILE: "",
        PI_ACTION_MAX_TURNS: String(remaining),
        ...(attempt ? {
          PI_ACTION_TIMEOUT_MINUTES: String(minutes),
          PI_ACTION_PROMPT: envOverrides.PI_ACTION_PROMPT + "\nThe previous response failed validation. Check JSON escaping, field lengths, prior IDs and resolution evidence before returning.",
        } : {}),
      },
    });
    turns += Number(res.outputs.turns || 0);
    run.turns = String(turns);
    run.modelUsed = res.outputs["model-used"] || run.requestedModel;
    const limited = res.outputs["rate-limited"] === "true";
    if (limited || res.code !== 0) {
      if (attempt) return { ...run, error: "invalid decision followed by an unsuccessful retry" };
      return limited ? { ...run, status: "rate-limited", error: "quota exhausted" } : { ...run, error: extractFailureDetail(res) };
    }
    const result = res.outputs.result;
    try {
      const { verdict } = assess(result, history, files);
      if (attempt && verdict === "approve" && !canRetryApproval) {
        return { ...run, error: "retry cannot replace an invalid or blocking verdict with approval" };
      }
      return { ...run, status: "ok", invalid: false, result, verdict, error: "" };
    } catch (error) {
      run.invalid = true;
      run.error = "unusable verdict: " + error.message;
      if (!attempt) {
        try {
          const { verdict, report } = parseResult(result);
          const findings = decodeReport(report).findings;
          canRetryApproval = verdict === "approve" && Array.isArray(findings) && !findings.length;
        } catch { /* never infer approval from an unreadable answer */ }
      }
    }
  }
  return run;
}

// Once a PR has history the classic contract must reconcile every prior ID, even after a retarget.
if (strategy === "behavioral" && history.scope === "full" && !history.previous && !history.earlier_rounds &&
    !history.open.length && !history.dismissed.length) {
  const { Quota, reviewBehaviors } = await import("./behavioral.mjs");
  const { references } = await import("./references.mjs");
  const lookup = delta => {
    if (!env("PI_ACTION_TOOLS").split(",").some(tool => tool.trim() === "grep")) return [];
    // A shallow checkout may have only the merge commit, not the PR head.
    const { head_sha: head } = JSON.parse(readFileSync(path.join(contextDir, "pr.json"), "utf8"));
    try {
      return references({ checkout: process.cwd(), head }, delta);
    } catch {
      summary("Head symbol lookup unavailable; investigators will trace callers from the checkout.");
      return [];
    }
  };
  const judge = { model: judgeModel, fallbacks: judgeFallbacks };
  let phase = "planning";
  const ask = async ({ name, slot, prompt, turns, minutes, noTools, continueModel, turnPool }) => {
    phase = name.split("-")[0];
    if (Buffer.byteLength(prompt) > 96000) {
      summary(name + ": input too large to review safely.");
      throw Error("Behavioral prompt too large");
    }
    const flags = ["--behavioral"];
    if (noTools) flags.push("--no-tools");
    else if (turnPool) flags.push("--turn-pool", turnPool);
    const { code, outputs } = await runSlot({
      name, transcriptName: name, flags,
      envOverrides: {
        PI_ACTION_PROMPT: prompt, PI_ACTION_PROMPT_FILE: "", PI_ACTION_SKILL: "",
        PI_ACTION_MODEL: continueModel || slot.model, PI_ACTION_FALLBACK_MODELS: continueModel ? "" : slot.fallbacks.join("\n"),
        PI_ACTION_THINKING: noTools ? "low" : slot === judge ? judgeThinking : reviewerThinking,
        PI_ACTION_MAX_TURNS: String(turns), PI_ACTION_TIMEOUT_MINUTES: String(minutes),
      },
    });
    if (outputs["rate-limited"] === "true") throw new Quota();
    const used = Number(outputs.turns);
    const borrowed = Number(outputs["borrowed-turns"] || 0);
    if (code || !outputs.result || !outputs["model-used"] || !Number.isSafeInteger(used) || used < 1 ||
        borrowed !== Math.max(0, used - turns) || (borrowed && !turnPool)) {
      summary(name + ": runner failed or returned no usable answer.");
      throw Error("Failed behavioral stage");
    }
    const wait = Number(outputs["pool-wait-ms"] || 0);
    summary(`${name}: ${used}/${turns + borrowed} turns (${borrowed} borrowed, ${wait} ms waiting).`);
    return { text: outputs.result, model: outputs["model-used"], turns: used };
  };
  try {
    const { result, advisories, reviewers, judgeRuns, stats, repairs } = await reviewBehaviors({
      files, history, limits, judgeTurns: Number(judgeMaxTurns || "25"), slots: modelSlots, judge,
      contextDir, maxAdvisories: Number(maxAdvisories), ask, lookup,
      slotContext: i => prepareSlotContext(path.join(workDir, "runs", `discovery-${i + 1}`), i),
    });
    if (repairs.length) {
      setOutput("format-repairs", String(repairs.length));
      for (const { name, repair } of repairs) summary(`${name}: verified ${repair} JSON formatting recovery.`);
    }
    const models = reviewers.map(r => r.model);
    const judges = [...new Set(judgeRuns.map(r => r.model))].sort().join(",");
    summary(`### Behavioral review · ${stats.tier}\n\n${stats.claims} hypotheses → ${stats.mechanisms} mechanisms in ${stats.batches} verification batches → ${stats.blockers} blockers, ${advisories.length} notes.\n\nTurns: ${stats.discoveryTurns} discovery + ${stats.judgeTurns} verification (cap ${stats.cap}).`);
    const limitations = reviewers.reduce((n, r) => n + r.limitations.length, 0);
    if (limitations) summary(`Investigators reported ${limitations} external limitations. See the discovery transcripts.`);
    setOutput("result", result);
    setOutput("advisories", JSON.stringify(advisories));
    setOutput("models-used", models.map(stripProviderPrefix).join(","));
    setOutput("judge-model-used", judges);
    setOutput("model-used", formatModelLabel(models, judges));
    setOutput("rate-limited", "false");
  } catch (error) {
    if (error instanceof Quota) {
      setOutput("rate-limited", "true");
      if (onRateLimit !== "skip") fail(TITLE, "Behavioral review quota exhausted.");
      warn(TITLE, "Behavioral review quota exhausted; no partial verdict published.");
    } else {
      const reason = error instanceof SyntaxError ? "invalid JSON" : "incomplete or invalid response";
      fail(TITLE, `Behavioral review stopped during ${phase}: ${reason}. Check the stage transcripts; no verdict published.`);
    }
  }
  process.exit(0);
}
if (strategy === "behavioral") summary("Follow-up: using the classic finding and dismissal contract.");

const slotDesc = modelSlots.map((slot) =>
  slot.fallbacks.length ? `${slot.model} (fallback: ${slot.fallbacks.join(", ")})` : slot.model,
);
const archive = path.join(workDir, "reviewers.json");
const replay = process.argv[2] === "--from-candidates";
const saved = replay ? JSON.parse(readFileSync(archive, "utf8")) : null;
if (replay) rmSync(archive);
if (replay && (!Array.isArray(saved) || saved.length !== modelSlots.length)) fail(TITLE, "Candidate count mismatch");
process.stdout.write(replay ? "Replaying saved reviewers.\n" : "Starting parallel reviewers: " + slotDesc.join("; ") + "\n");
const reviewerPromises = modelSlots.map(async ({ model, fallbacks }, index) => {
  const label = slotLabel(index);
  if (replay) {
    const { modelUsed, status, result } = saved[index];
    if (!["ok", "failed", "rate-limited"].includes(status)) throw Error("Invalid candidate status");
    const verdict = status === "ok" ? assess(result, history, files).verdict : "";
    return { slot: label, requestedModel:model, status, modelUsed, result, verdict, turns:"0", error:"" };
  }
  const slug = `reviewer-${label.toLowerCase()}`;
  const slotDir = path.join(workDir, "runs", slug);
  mkdirSync(slotDir, { recursive: true, mode: 0o700 });
  const slotContextDir = prepareSlotContext(slotDir, index);
  const focus = index % 2 === 0
    ? "Trace changed behavior through callers. Compare the original and new outcomes on ordinary inputs, failures and interruptions."
    : "Trace state transitions across callers. For shared or deferred work, enumerate who can set, consume or clear it. Check what happens when unrelated operations interleave, including across awaits.";
  const prompt =
    `Review pull request #${prNumber} in ${repo} following the pr-review skill in ${history.scope} scope, and end with your ` +
    `verdict message. The prefetched context directory is ${slotContextDir}. Review mode: ${mode}.\n` +
    `Discovery pass: ${focus} Look for a concrete counterexample before concluding the change is safe. ` +
    "Do not discard a demonstrated regression merely because it needs an uncommon but supported sequence. Apply the publication threshold after tracing it.";
  const transcript = `${slug}-${stripProviderPrefix(model).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
  const run = await runDecision(slug, transcript, {
    PI_ACTION_PROMPT: prompt,
    PI_ACTION_SKILL: reviewerSkill,
    PI_ACTION_MODEL: model,
    PI_ACTION_FALLBACK_MODELS: fallbacks.join("\n"),
    PI_ACTION_THINKING: reviewerThinking,
  });
  return { ...run, slot: label };
});

const reviewerRuns = await Promise.all(reviewerPromises);

for (const run of reviewerRuns) {
  if (run.status === "rate-limited") {
    warn(TITLE, `Reviewer ${run.slot} (${run.requestedModel}) hit gateway quota cooldown and was skipped.`);
  } else if (run.status === "failed") {
    warn(TITLE, `Reviewer ${run.slot} (${run.requestedModel}) failed: ${run.error}`);
  } else {
    process.stdout.write(
      `pi-pr-review-fusion: Reviewer ${run.slot} (${run.modelUsed}) -> ${run.verdict} in ${run.turns} turn(s).\n`,
    );
  }
}

setOutput("reviewer-verdicts", reviewerRuns.map(r => r.verdict || r.status).join(","));
const decision = decideFusionOutcome(reviewerRuns);
if (process.argv[2] === "--save-candidates" && !["fail", "rate-limited"].includes(decision.action)) {
  const inputs = reviewerRuns.map(({ status, modelUsed, result }) => ({ status, modelUsed, result }));
  // Do not leave model identities next to the anonymized candidates during synthesis.
  process.on("exit", () => writeFileSync(archive, JSON.stringify(inputs), { mode: 0o600, flag: "wx" }));
}

function writeFusionSummary(judgeInfo) {
  summary("### Pi fusion review\n");
  summary("| Slot | Model | Outcome | Turns |");
  summary("|---|---|---|---|");
  for (const run of reviewerRuns) {
    const outcome =
      run.status === "ok"
        ? run.verdict
        : `${run.status}${run.error ? ` (${run.error.slice(0, 120)})` : ""}`;
    summary(`| Reviewer ${run.slot} | \`${stripProviderPrefix(run.modelUsed)}\` | ${outcome} | ${run.turns} |`);
  }
  if (judgeInfo) {
    summary(`| Synthesizer | \`${stripProviderPrefix(judgeInfo.model)}\` | ${judgeInfo.outcome} | ${judgeInfo.turns} |`);
  }
  summary("");
}

// ---------------------------------------------------------------------------
// Phase 2: Short-circuit or synthesize
// ---------------------------------------------------------------------------

if (decision.action === "rate-limited") {
  writeFusionSummary(null);
  setOutput("rate-limited", "true");
  setOutput("model-used", formatModelLabel(modelSlots.map((slot) => slot.model)));
  setOutput("models-used", "");
  if (onRateLimit === "skip") {
    warn(TITLE, "Every reviewer model hit gateway quota cooldown; skipping review.");
    process.exit(0);
  }
  fail(TITLE, "Every reviewer model hit gateway quota cooldown.");
}

if (decision.action === "fail") {
  writeFusionSummary(null);
  setOutput("rate-limited", "false");
  fail(TITLE, `Review failed: ${decision.reason}`);
}

if (decision.action === "passthrough") {
  const winner = decision.run;
  writeFusionSummary({ model: "skipped", outcome: "single surviving reviewer", turns: "0" });
  setOutput("result", winner.result);
  setOutput("model-used", stripProviderPrefix(winner.modelUsed));
  setOutput("models-used", stripProviderPrefix(winner.modelUsed));
  setOutput("rate-limited", "false");
  process.exit(0);
}

if (decision.action === "short-circuit-approve") {
  const label = formatModelLabel(decision.runs.map((r) => r.modelUsed));
  writeFusionSummary({
    model: "skipped",
    outcome: "unanimous clean approval",
    turns: "0",
  });
  setOutput("result", decision.runs[0].result);
  setOutput("model-used", label);
  setOutput("models-used", decision.runs.map((r) => stripProviderPrefix(r.modelUsed)).join(","));
  setOutput("rate-limited", "false");
  process.exit(0);
}

// Synthesize 2+ surviving reviewers via anonymized skeptical verifier pass.
const surviving = decision.runs;
const candidatesDir = path.join(workDir, "candidates");
mkdirSync(candidatesDir, { recursive: true, mode: 0o700 });
const candidateFiles = [];
for (const run of surviving) {
  const filename = `reviewer-${run.slot.toLowerCase()}.md`;
  candidateFiles.push(filename);
  writeFileSync(
    path.join(candidatesDir, filename),
    `# Reviewer ${run.slot}\n\n${run.result.trim()}\n`,
    "utf8",
  );
}

const judgePrompt =
  `Synthesize and verify the independent pull request reviews for #${prNumber} in ${repo} following the ` +
  `pr-review-fusion skill in ${history.scope} scope, and end with your final verdict message. The prefetched PR context directory ` +
  `is ${contextDir}. The anonymized candidate reviews directory is ${candidatesDir} ` +
  `(${candidateFiles.join(", ")}). Review mode: ${mode}. ` +
  "Evaluate each distinct claim on its evidence, not the vote count. Another reviewer reporting no findings is not a rebuttal. " +
  "Check newly introduced behavior against the PR’s stated requirements as well as the base. A feature absent on base can still be broken by this change.";

process.stdout.write(`pi-pr-review-fusion: running skeptical verifier (${judgeModel}) across ${surviving.length} candidate review(s)...\n`);

const judgeRes = await runDecision("judge", "judge", {
  PI_ACTION_PROMPT: judgePrompt,
  PI_ACTION_SKILL: judgeSkill,
  PI_ACTION_MODEL: judgeModel,
  PI_ACTION_FALLBACK_MODELS: judgeFallbacks.join("\n"),
  PI_ACTION_THINKING: judgeThinking,
});

if (judgeRes.status !== "ok") {
  writeFusionSummary({ model: judgeRes.modelUsed, outcome: judgeRes.status, turns: judgeRes.turns });
  if (judgeRes.status === "rate-limited") {
    setOutput("rate-limited", "true");
    if (onRateLimit !== "skip") fail(TITLE, "Verifier quota exhausted.");
    warn(TITLE, "Verifier quota exhausted; preserving previous review rather than dropping findings.");
    process.exit(0);
  }
  fail(TITLE, "Synthesizer failed: " + judgeRes.error);
}

const actualJudgeModel = judgeRes.modelUsed;
setOutput("judge-model-used", actualJudgeModel);
const modelLabel = formatModelLabel(
  surviving.map((r) => r.modelUsed),
  actualJudgeModel,
);
writeFusionSummary({
  model: actualJudgeModel,
  outcome: judgeRes.verdict,
  turns: judgeRes.turns,
});
setOutput("result", judgeRes.result);
setOutput("model-used", modelLabel);
setOutput("models-used", surviving.map((r) => stripProviderPrefix(r.modelUsed)).join(","));
setOutput("rate-limited", "false");
flushTranscripts();
