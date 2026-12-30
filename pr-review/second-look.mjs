#!/usr/bin/env node
/**
 * One fresh model run for each finding that an agent declined since the last review. It alone can clear a finding: without a
 * clear answer that the code and the recorded facts bear out, the finding stays open. Runs before the reviewers. When the commit was reviewed already, a decline or a
 * dismissal needs no reviewers (`settled` in review-history.json), so that settling a finding never starts another round.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { env, setOutput, summary, warn } from "../lib/common.mjs";
import { parseGithubOutput } from "../pr-review-fusion/fusion-lib.mjs";
import { hasCode, lookPrompt, objection, parseLook, textOf } from "./declines.mjs";
import { HISTORY_FILE, addedLines } from "./review.mjs";

const MINUTES = 8;
const dir = env("PI_CONTEXT_DIR");
const read = (name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"));
const history = read(HISTORY_FILE);
const pr = read("pr.json");
const { previous, declines = [] } = history;
delete history.declines;

const models = new Set();

function look(finding, { evidence }) {
  if (env("PI_SECOND_LOOK", "true") !== "true") return { reason: "The second look is switched off." };
  const temp = path.join(env("RUNNER_TEMP", "/tmp"), "pi-second-look");
  const work = path.join(temp, String(finding.id));
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const outputs = path.join(work, "outputs");
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "runner.mjs")], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: (MINUTES + 1) * 60_000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      RUNNER_TEMP: work,
      GITHUB_OUTPUT: outputs,
      GITHUB_STEP_SUMMARY: path.join(work, "summary"),
      PI_ACTION_PROMPT: lookPrompt({ pr, finding, evidence, diff: path.join(dir, "diff.patch") }),
      PI_ACTION_PROMPT_FILE: "",
      PI_ACTION_SKILL: "",
      PI_ACTION_GH_TOKEN: "",
      PI_ACTION_TOOLS: "read,grep,find,ls",
      PI_ACTION_MAX_TURNS: "30",
      PI_ACTION_TIMEOUT_MINUTES: String(MINUTES),
      PI_ACTION_ON_RATE_LIMIT: "skip",
    },
  });
  const said = parseGithubOutput(textOf(outputs));
  setOutput("second-look-transcripts", path.join(temp, "*.jsonl"));
  if (existsSync(path.join(work, "pi-session.jsonl"))) renameSync(path.join(work, "pi-session.jsonl"), path.join(temp, `second-look-${finding.id}.jsonl`));
  const answer = run.status === 0 ? parseLook(said.result) : undefined;
  if (answer) {
    models.add(said["model-used"]);
    if (answer.decision === "fix") return { clears: false, reason: answer.reason };
    const but = objection(answer, finding, { textOf, added: addedLines(textOf(path.join(dir, "diff.patch"))) });
    return but ? { reason: `The second look would let it wait, but ${but}. It said: ${answer.reason}` } : { clears: true, reason: answer.reason };
  }
  warn("pi-second-look", `No clear answer on finding ${finding.id}; it stays open.`);
  process.stdout.write(`${run.stdout ?? ""}`.replace(/^::/gm, "").slice(-2000) + "\n");
  return { reason: "The second look gave no clear answer." };
}

let declined = previous?.declined ?? [];
for (const decline of declines) {
  const { id, comment, evidence } = decline;
  const finding = history.open.find((f) => f.id === id);
  const file = textOf(finding.path);
  const before = declined.find((d) => d.id === id);
  if (before && hasCode(file, before.code)) {
    // A copy: posting compares `previous` with the review on GitHub.
    declined = declined.map((d) => (d === before ? { ...d, seen: comment } : d));
    summary(`- Finding ${id} was declined again, and its code has not changed: the first decision stands.`);
    continue;
  }
  const { clears, reason } = look(finding, decline);
  const record = { comment, evidence: evidence.slice(0, 1000), reason };
  declined = declined.filter((d) => d.id !== id);
  if (clears) {
    history.open = history.open.filter((f) => f.id !== id);
    history.dismissed.push({ ...finding, by: "second look", ...record });
  } else declined.push({ id, seen: comment, judged: clears === false, ...record });
  summary(`- Second look at finding ${id}: **${clears ? "cleared" : "stays open"}**. ${reason}`);
}
history.declined = declined;
history.root = process.cwd();

// A review that was dismissed on GitHub is none: settling must not bring an approval back.
const reviewed = previous && previous.event !== "DISMISSED" && !previous.afterPartial && previous.head === pr.head_sha && previous.base === pr.base;
// The run of an earlier comment may have taken in this one already.
const comment = env("GITHUB_EVENT_NAME") === "issue_comment" ? JSON.parse(textOf(env("GITHUB_EVENT_PATH"))).comment.body : "@pi review";
if (reviewed && (declines.length || history.accepted.length || !/^@pi[ \t]+review$/i.test(comment.trim()))) {
  history.settled = true;
  setOutput("model-used", [...models].join(" + "));
}
writeFileSync(path.join(dir, HISTORY_FILE), `${JSON.stringify(history, null, 2)}\n`);
