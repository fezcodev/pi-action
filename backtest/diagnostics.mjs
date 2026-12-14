import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseGithubOutput } from "../pr-review-fusion/fusion-lib.mjs";
import { parseResult } from "../pr-review/review.mjs";
import { assess } from "../pr-review/lifecycle.mjs";

// Only derived metadata crosses the subprocess boundary. Never include answers, arguments or stderr.
export function shape(outputs, history, files) {
  const answer = outputs.result ?? "";
  const repair = outputs["format-repair"] === "true";
  const meta = { repair, bytes: Buffer.byteLength(answer) };
  if (outputs["rate-limited"] === "true") return { ...meta, reason: "quota" };
  if (!answer) return { ...meta, reason: "no-output" };
  try {
    const { verdict, report } = parseResult(answer);
    meta.verdict = ["approve", "request-changes"].includes(verdict) ? verdict : "invalid";
    meta.format = !report ? "empty" : report.startsWith("{") ? "object" : report.startsWith("```") ? "fenced" : "other";
    meta.closed = report.endsWith("}") || report.endsWith("\n```");
    assess(answer, history, files);
    return { ...meta, reason: "valid" };
  } catch (e) {
    const reason =
      !meta.verdict || meta.verdict === "invalid"
        ? "verdict"
        : e.message === "Expected JSON after VERDICT"
        ? "json"
        : /prior|resolution|original|existing|dismissed/i.test(e.message)
        ? "lifecycle"
        : "schema";
    return { ...meta, reason };
  }
}

export function failure(work, head, status, history, files) {
  const dir = path.join(work, "runs");
  const slots = {};
  try {
    for (const slot of readdirSync(dir).filter((s) => /^(judge|reviewer-(?:[a-z]|\d+))(?:-retry)?$/.test(s))) {
      const output = readFileSync(path.join(dir, slot, "github-output.txt"), "utf8");
      slots[slot] = shape(parseGithubOutput(output), history, files);
    }
  } catch {
    /* runner stopped before writing output */
  }
  return Error("Fusion failed: " + JSON.stringify({ head, status, slots }));
}
