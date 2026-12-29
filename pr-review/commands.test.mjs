import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../examples/workflows/pi-review-commands.yml", import.meta.url), "utf8");
const authorize = workflow.split("        run: |\n")[1].split("\n  review:")[0];

function command(t, body, env = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-command-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, "event"), JSON.stringify({ comment: { body } }));
  writeFileSync(path.join(cwd, "output"), "");
  const script = `
    gh() {
      case "$2" in
        repos/org/repo/collaborators/user/permission)
          if [[ -n "\${ERROR:-}" ]]; then echo "gh: error (HTTP $ERROR)" >&2; return 1; fi
          echo "\${ACCESS:-write}" ;;
        repos/org/repo/pulls/10)
          echo '{"state":"open","user":{"type":"User"},"head":{"sha":"head","repo":{"full_name":"org/repo"}},"base":{"ref":"main","sha":"base"},"merge_commit_sha":"merge"}' ;;
        repos/org/repo/git/commits/merge) echo "\${PARENTS:-base head}" ;;
        *) return 1 ;;
      esac
    }
  `;
  const proc = spawnSync("bash", ["-c", script + authorize], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_EVENT_PATH: "event",
      GITHUB_REPOSITORY: "org/repo",
      GITHUB_OUTPUT: "output",
      GITHUB_STEP_SUMMARY: "summary",
      LOGIN: "user",
      PR: "10",
      ...env,
    },
  });
  assert.equal(proc.status, env.ERROR === "502" ? 1 : 0, proc.stdout + proc.stderr);
  return readFileSync(path.join(cwd, "output"), "utf8");
}

test("command example trims and anchors commands, pins the test merge and keeps the reviewed head", (t) => {
  assert.ok(workflow.includes("contains(github.event.comment.body, '@pi')"));
  assert.ok(workflow.includes("ref: ${{ needs.authorize.outputs.merge }}"));
  assert.ok(workflow.includes("head-sha: ${{ needs.authorize.outputs.head }}"));
  for (const body of ["  @PI\tREVIEW  \r\n", "\n @Pi  dismiss 1 reason \n", "@pi agent declines 1: evidence"]) {
    assert.equal(command(t, body), "head=head\nbase=main\nmerge=merge\n");
  }
  for (const body of ["> @pi review", "@pi review now", "@pi reviewer", "@pi declines 1"]) {
    assert.equal(command(t, body), "");
  }
  assert.equal(command(t, "@pi review", { PARENTS: "old-base head" }), "");
  assert.equal(command(t, "@pi review", { PARENTS: "base old-head" }), "");
});

test("command authorization skips expected denials and fails on unexpected API errors", (t) => {
  for (const env of [{ ACCESS: "read" }, { ERROR: "403" }, { ERROR: "404" }, { ERROR: "502" }]) {
    assert.equal(command(t, "@pi review", env), "");
  }
});
