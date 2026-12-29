import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseGithubOutput } from "../pr-review-fusion/fusion-lib.mjs";
import { assess } from "./lifecycle.mjs";

test("real review runner inlines the contract and uses exactly one tool-free formatting turn", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-output-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const provider = path.join(dir, "node_modules/@hank-warren/pi-cliproxyapi-provider");
  mkdirSync(provider, { recursive: true });
  writeFileSync(path.join(provider, "index.ts"), "");
  writeFileSync(path.join(dir, "offline.mjs"), `globalThis.fetch=async()=>Response.json({data:[{id:'gpt-6.3-astra'}]});`);
  writeFileSync(
    path.join(dir, "pi"),
    `#!${process.execPath}
const fs = require('node:fs');
const args=process.argv.slice(2);
if (args.includes('--list-models')) process.exit(0);
const repair = args.includes('--no-tools');
if (!args.at(-1).includes('Review policy and mandatory response format')) process.exit(2);
if (repair && (args.includes('--tools') || args.includes('--skill') || !args.at(-1).includes('x.js:3'))) process.exit(3);
fs.appendFileSync('calls',repair ? 'format;' : 'review;');
const text='VERDICT: request-changes\\n'+(repair ? JSON.stringify({fixed:[],findings:[{key:'cache',path:'x.js',line:3,title:'Cache',cause:'New caller.',impact:'Old value.',fix:'Invalidate.',steps:'Any call.',conditions:[],consequence:'other'}]}) : 'x.js:3 New caller. Old value. Invalidate. Consequence: other');
for(const event of [{type:'turn_start'},{type:'message_end',message:{role:'assistant',content:text}},{type:'agent_end'}]) console.log(JSON.stringify(event));
`,
    { mode: 0o755 }
  );
  const file = path.join(dir, "out");
  execFileSync(
    process.execPath,
    ["--import", path.join(dir, "offline.mjs"), path.resolve(import.meta.dirname, "../runner.mjs"), "--review"],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: file,
        PI_ACTION_CPA_API_KEY: "offline-fixture",
        PI_ACTION_CPA_BASE_URL: "https://example.invalid/v1",
        PI_ACTION_MODEL: "gpt-6.3-astra",
        PI_ACTION_EXTENSION_DIR: dir,
        PI_ACTION_SKILL: dir,
        PI_ACTION_TOOLS: "read",
        PI_ACTION_PROMPT: "Review.",
      },
    }
  );
  const out = parseGithubOutput(readFileSync(file, "utf8"));
  assert.equal(readFileSync(path.join(dir, "calls"), "utf8"), "review;format;");
  assert.equal(out["format-repair"], "true");
  assert.equal(out.turns, "2");
  assert.equal(assess(out.result, { open: [], dismissed: [], next: 1 }, [{ filename: "x.js" }]).open[0].line, 3);
});
