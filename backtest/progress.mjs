import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only the current round enters fusion. The archive, future rounds and scoring remain outside its work directory.
function candidateArchive(args, key) {
  const source = args["from-candidates"];
  const target = args["save-candidates"];
  if (source === undefined && target === undefined) return null;
  if ((source !== undefined && target !== undefined) || !(source || target))
    throw Error("Use one candidate directory with --live");
  const dir = path.resolve(source || target);
  const manifest = path.join(dir, "manifest.json");
  if (target && !args.resume) {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(manifest, JSON.stringify({ key, id: randomUUID() }), { flag: "wx", mode: 0o600 });
  }
  const meta = JSON.parse(readFileSync(manifest, "utf8"));
  if (!meta.id || meta.key !== key) throw Error("Candidate archive does not match replay inputs");
  return {
    id: meta.id,
    frozen: Boolean(source),
    round(index, head, reviews) {
      const file = path.join(dir, index + 1 + ".json");
      if (source || existsSync(file)) {
        const { digest, data } = JSON.parse(readFileSync(file, "utf8"));
        if (
          digest !== hash(data) ||
          data.archive !== meta.id ||
          data.index !== index ||
          data.head !== head ||
          (!source && hash(data.reviews) !== hash(reviews))
        )
          throw Error("Mismatched candidate snapshot");
        return { ...data, digest };
      }
      return {
        save(slots) {
          const data = { archive: meta.id, index, head, reviews, slots };
          const digest = hash(data);
          const next = file + "." + randomUUID();
          writeFileSync(next, JSON.stringify({ digest, data }), { flag: "wx", mode: 0o600 });
          renameSync(next, file);
          this.digest = digest;
        },
      };
    },
  };
}

export function progress(args, inputs) {
  const { checkpoint, resume, live } = args;
  const { judge, ...shared } = inputs;
  const revision = args["candidate-revision"];
  if (revision !== undefined && (!args["from-candidates"] || !/^[a-f0-9]{40}$/.test(revision)))
    throw Error("--candidate-revision requires a full capture SHA and --from-candidates");
  if (!live && (args["from-candidates"] !== undefined || args["save-candidates"] !== undefined))
    throw Error("Candidates require --live");
  if (checkpoint && resume) throw Error("Use --checkpoint or --resume, not both");
  if (!live && !checkpoint && !resume) return { rows: [], reviews: [], save() {} };
  const file = path.resolve(
    resume ?? checkpoint ?? path.join(mkdtempSync(path.join(tmpdir(), "pi-backtest-")), "progress.json")
  );
  const digest = createHash("sha256").update(JSON.stringify(shared));
  const captured = revision ? digest.copy() : null;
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
    if (captured) {
      const file = path.posix.join("backtest", source);
      captured.update(execFileSync("git", ["show", revision + ":" + file], { cwd: import.meta.dirname }));
    }
  }
  const sourceKey = digest.digest("hex");
  const candidates = candidateArchive(args, captured?.digest("hex") ?? sourceKey);
  const verifier = args["verify-findings"]
    ? hash(["verify.mjs", "../pr-review-fusion/consequences.mjs"].map(file => readFileSync(new URL(file, import.meta.url), "utf8")))
    : undefined;
  const consequences = args["consequence-policy"];
  const key = hash({ sourceKey, judge, archive: candidates?.id, frozen: candidates?.frozen, verifier, revision, consequences });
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
    candidates,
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
