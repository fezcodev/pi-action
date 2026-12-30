#!/usr/bin/env node
/**
 * Write the review round history for pr-review and pr-review-fusion into the context directory.
 *
 * - `--validate`: validate `PI_ROUND_CAP` before any token is minted.
 * - Default mode: read `pr.json` and `reviews.json` from `PI_CONTEXT_DIR`, write
 *   `review-history.json`, and, when an earlier round reviewed an ancestor of the head, the
 *   diff since that commit as `since-last-review.patch`.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { checkpoint, partialMarker, prepareHistory, priorFindings, scope } from "./lifecycle.mjs";
import { newDeclines } from "./declines.mjs";
import { completedChecks } from "./evidence.mjs";
import { api, env, fail, summary, warn } from "../lib/common.mjs";
import { HISTORY_FILE, SINCE_LAST_REVIEW_FILE, parseRoundCap, reviewHistory } from "./review.mjs";

const TITLE = "pi-pr-review";

let roundCap;
try {
  roundCap = parseRoundCap(process.env.PI_ROUND_CAP);
} catch (error) {
  fail(TITLE, error.message);
}

if (process.argv.includes("--validate")) {
  process.exit(0);
}

const repo = env("PI_REPO");
const contextDir = env("PI_CONTEXT_DIR");
if (!repo || !contextDir) {
  fail(TITLE, "PI_REPO and PI_CONTEXT_DIR are required.");
}

const readJson = (name) => JSON.parse(readFileSync(path.join(contextDir, name), "utf8"));
const pr = readJson("pr.json");
const headSha = String(pr.head_sha ?? "");
let bot = env("PI_REVIEW_BOT");
if (bot === "resolve-viewer") {
  const viewer = ghApi("graphql", ["-f", "query=query { viewer { login } }", "--jq", ".data.viewer.login"]);
  bot = viewer.stdout?.trim();
  if (viewer.status !== 0 || !bot || bot === "null") fail(TITLE, "Cannot identify the supplied github-token's review author.");
}
const reviews = readJson("reviews.json");
if (process.env.PI_FETCH_CHECKS === "true") {
  const res = ghApi(
    "repos/" + repo + "/commits/" + headSha + "/check-runs?per_page=100",
    ["--paginate", "--jq", ".check_runs[] | {name,head_sha,conclusion,completed_at} | tojson"],
    process.env.PI_CHECKS_TOKEN
  );
  try {
    if (res.status !== 0) throw Error("Incomplete check metadata");
    const checks = res.stdout.split("\n").filter(Boolean).map((row) => JSON.parse(row));
    pr.checks = completedChecks(checks, headSha, new Date().toISOString());
  } catch {
    pr.checks = [];
    warn(TITLE, "Check metadata unavailable; continuing without it (checks: read).");
  }
  writeFileSync(path.join(contextDir, "pr.json"), JSON.stringify(pr));
}
const ours = reviews.filter((r) => !r.body?.includes(partialMarker));
const history = reviewHistory(ours, headSha, roundCap, bot);
const previous = checkpoint(reviews, bot);
const comments = existsSync(path.join(contextDir, "issue-comments.json")) ? readJson("issue-comments.json") : [];
const permissions = new Map();
function canDismiss(login) {
  if (!permissions.has(login)) {
    const response = api(
      "GET",
      "repos/" + repo + "/collaborators/" + encodeURIComponent(login) + "/permission",
      undefined,
      { allowFailure: true }
    );
    permissions.set(login, ["admin", "maintain", "write"].includes(response?.permission));
  }
  return permissions.get(login);
}
const ignored = new Map();
const findings = priorFindings(previous, comments, canDismiss, (reason) => {
  ignored.set(reason, (ignored.get(reason) ?? 0) + 1);
});
for (const [reason, count] of ignored) summary(`- Ignored Pi dismissal (×${count}): ${reason}`);
prepareHistory(history, pr, previous, findings, bot);
history.seen = Math.max(previous?.seen ?? 0, ...comments.map((c) => c.id));
if (previous) {
  history.declines = newDeclines(previous, findings.open, comments, canDismiss, (reason) =>
    summary(`- Ignored an agent's decline: ${reason}`)
  );
}
if (bot) {
  const save = (name, data) => writeFileSync(path.join(contextDir, name), JSON.stringify(data));
  save(
    "issue-comments.json",
    comments.filter((c) => !/^\s*@pi\b/i.test(c.body))
  );
  save(
    "reviews.json",
    reviews.filter((r) => !r.body?.includes("<!-- pi-review-v1:"))
  );
}

function ghApi(route, extraArgs = [], token) {
  return spawnSync("gh", ["api", route, ...extraArgs], {
    env: token ? { ...process.env, GH_TOKEN: token } : process.env,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

const patchPath = path.join(contextDir, SINCE_LAST_REVIEW_FILE);
rmSync(patchPath, { force: true });
history.since_last_review = null;

if (history.last_reviewed_sha && headSha) {
  const route = `repos/${repo}/compare/${history.last_reviewed_sha}...${headSha}`;
  const status = ghApi(route, ["--jq", ".status"]);
  const compareStatus = status.status === 0 ? status.stdout.trim() : "";
  if (compareStatus === "ahead") {
    const diff = ghApi(route, ["-H", "Accept: application/vnd.github.diff"]);
    if (diff.status === 0) {
      writeFileSync(patchPath, diff.stdout, "utf8");
      history.since_last_review = SINCE_LAST_REVIEW_FILE;
    } else {
      history.since_last_review_unavailable = "GitHub did not return the diff since the last review";
    }
  } else {
    // A rebase or force-push leaves no clean incremental diff; reviewers fall back to the full diff.
    history.since_last_review_unavailable = compareStatus
      ? `the head is ${compareStatus} relative to the last reviewed commit (rebased or force-pushed)`
      : "the last reviewed commit is no longer reachable";
  }
  if (history.since_last_review_unavailable) {
    warn(TITLE, `No diff since the last review: ${history.since_last_review_unavailable}.`);
  }
}

history.scope = scope(history);
copyFileSync(new URL("./contract.md", import.meta.url), path.join(contextDir, "contract.md"));
writeFileSync(path.join(contextDir, HISTORY_FILE), `${JSON.stringify(history, null, 2)}\n`, "utf8");
process.stdout.write(
  `pi-pr-review: review round ${history.round} of cap ${history.round_cap}` +
    `${history.since_last_review ? `, diff since ${history.last_reviewed_sha.slice(0, 7)} attached` : ""}.\n`
);
