#!/usr/bin/env node
/**
 * Write the diff GitHub has for `base...head`, made with git, for when `gh` does not give it: GitHub refuses
 * more than 20,000 lines, and gh refuses terminal escape codes.
 *
 * Usage: git-diff.mjs owner/name base-sha head-sha output-file
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { env, run } from "../lib/common.mjs";

const [repo, base, head, output] = process.argv.slice(2);
// Two commits in a repository of their own: the checkout may be shallow, and stays as it is.
const dir = mkdtempSync(path.join(env("RUNNER_TEMP") || tmpdir(), "pi-git-diff-"));
const git = (args, stdout = "ignore") => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", stdout, "pipe"] });

try {
  const mergeBase = run("gh", ["api", `repos/${repo}/compare/${base}...${head}`, "--jq", ".merge_base_commit.sha"]).trim();
  git(["init", "--quiet", "--bare"]);
  // git asks gh for the token, so it is in no argument, file or log.
  const login = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
  const url = `${env("GITHUB_SERVER_URL", "https://github.com")}/${repo}`;
  git([...login, "fetch", "--quiet", "--no-tags", "--depth=1", url, mergeBase, head]);
  git(["diff-tree", "-p", "--find-renames", mergeBase, head], openSync(output, "w"));
  process.stdout.write("pi-pr-review: GitHub did not give the diff, so git made it.\n");
} catch (error) {
  process.stderr.write(`pi-pr-review: git could not make the diff: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
