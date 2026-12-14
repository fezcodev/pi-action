import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function progress({ checkpoint, resume, live }, inputs) {
  if (checkpoint && resume) throw Error("Use --checkpoint or --resume, not both");
  if (!live && !checkpoint && !resume) return { rows: [], reviews: [], save() {} };
  const file = path.resolve(
    resume ?? checkpoint ?? path.join(mkdtempSync(path.join(tmpdir(), "pi-backtest-")), "progress.json")
  );
  const digest = createHash("sha256").update(JSON.stringify(inputs));
  for (const source of [
    "cli.mjs",
    "progress.mjs",
    "evaluate.mjs",
    "descriptions.mjs",
    "diagnostics.mjs",
    "../runner.mjs",
    "../lib/common.mjs",
    "../pr-review/contract.md",
    "../pr-review/review.mjs",
    "../pr-review/format.mjs",
    "../pr-review/evidence.mjs",
    "../pr-review/lifecycle.mjs",
    "../pr-review/skill/SKILL.md",
    "../pr-review-fusion/skill/SKILL.md",
    "../pr-review-fusion/fusion.mjs",
    "../pr-review-fusion/fusion-lib.mjs",
  ]) {
    digest.update(readFileSync(new URL(source, import.meta.url)));
  }
  const key = digest.digest("hex");
  const state = resume ? JSON.parse(readFileSync(file, "utf8")) : { key, rows: [], reviews: [] };
  if (
    state.key !== key ||
    !Array.isArray(state.reviews) ||
    !Array.isArray(state.rows) ||
    state.rows.some((row, i) => row.head !== inputs.heads[i])
  )
    throw Error("Checkpoint does not match this replay");
  const write = (name) => writeFileSync(name, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  if (!resume) write(file);
  console.error("Replay checkpoint:", file);
  return {
    rows: state.rows,
    reviews: state.reviews,
    save() {
      const next = `${file}.${randomUUID()}`;
      write(next);
      renameSync(next, file);
      console.error(`Completed ${state.rows.length}/${inputs.heads.length}`);
    },
  };
}
