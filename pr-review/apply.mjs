#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { api, env, fail, run, setOutput, summary, warn, paginate } from "../lib/common.mjs";
import { textOf } from "./declines.mjs";
import { checkpoint, publication } from "./lifecycle.mjs";
import { postWithRecovery } from "./post.mjs";
import { hasReviewOrder, leakedSecrets, reviewsToCollapse, staleBlockingReviews } from "./review.mjs";

const TITLE = "pi-pr-review";

const repo = env("PI_REPO");
const pr = Number.parseInt(env("PI_PR"), 10);
const headSha = env("PI_HEAD_SHA");
const baseRef = env("PI_BASE_REF");
const partialDiff = env("PI_PARTIAL_DIFF") === "true";
const mode = env("PI_REVIEW_MODE", "verdict");
const dryRun = env("PI_DRY_RUN") === "true";
const contextDir = env("PI_CONTEXT_DIR");
if (!repo || !Number.isInteger(pr) || !headSha || !contextDir) fail(TITLE, "Missing reviewed snapshot.");
const read = (file) => JSON.parse(readFileSync(path.join(contextDir, file), "utf8"));
const history = read("review-history.json");
const snapshot = read("pr.json");
if (snapshot.head_sha !== headSha || snapshot.base !== baseRef) fail(TITLE, "Review snapshot changed.");
let plan;
try {
  plan = publication({
    history,
    pr: snapshot,
    files: read("files.json"),
    result: process.env.PI_RESULT,
    mode,
    model: env("PI_MODEL_USED"),
    partial: partialDiff,
    delta: history.since_last_review ? readFileSync(path.join(contextDir, history.since_last_review), "utf8") : "",
    repo,
    textOf: (file) => textOf(path.join(history.root ?? "", file)),
    server: env("GITHUB_SERVER_URL", "https://github.com"),
  });
} catch (error) {
  fail(TITLE, "Unusable review: " + error.message);
}
const { body } = plan;
if (leakedSecrets(body + JSON.stringify([plan.state, plan.deferred]), process.env.PI_GUARDED_SECRETS).length) {
  fail(TITLE, "Review contains a guarded credential.");
}
setOutput("verdict", plan.verdict);

summary(`### Pi review${dryRun ? " (dry run)" : ""}\n`);
summary(`Verdict: **${plan.verdict}** · event: \`${plan.event}\`\n`);

summary(
  "Scope: " +
    (history.settled ? "none, only what was settled" : history.scope) +
    " · round " +
    history.round +
    " · " +
    plan.state.open.length +
    " outstanding · " +
    plan.fixed.length +
    " fixed · " +
    history.accepted.length +
    " dismissals accepted"
);
summary(`\nProduct code: ${plan.state.first} lines added at the first review, ${plan.lines} now.`);
if (plan.state.deferred.length) {
  summary("\n#### True, but not work for this PR\n\nLeft out of the review because they need bad luck or bad intent that this PR does not have to answer for.\n");
  for (const { key, title, path, line } of plan.state.deferred) {
    const now = plan.deferred.find((f) => f.key === key);
    summary(`- **${title}** (\`${path}:${line}\`)${now ? `: ${now.cause} ${now.impact} ${now.fix}${now.conditions.length ? ` Needs: ${now.conditions.map((c) => c.what).join(" ")}` : ""}` : ", from an earlier round"}`);
  }
}
if (dryRun) {
  summary(`<details><summary>Review body</summary>\n\n${plan.visible}\n</details>`);
  setOutput("event", plan.event);
  process.exit(0);
}

const route = "repos/" + repo + "/pulls/" + pr;
const list = () =>
  paginate(route + "/reviews?per_page=100").map((r) => ({ ...r, author: r.user.login, author_type: r.user.type }));
function checkSnapshot(reviews) {
  const live = api("GET", route);
  // An advancing base branch doesn't trigger another run. The next checkpoint comparison forces a full review.
  if (live.state !== "open" || live.head.sha !== headSha || live.base.ref !== baseRef) {
    warn(TITLE, "PR changed since review; not posting.");
    process.exit(0);
  }
  const current = checkpoint(reviews, history.bot);
  if (JSON.stringify(current) !== JSON.stringify(history.previous))
    fail(TITLE, "Another review changed the checkpoint; rerun.");
}
const before = list();
checkSnapshot(before);
const prior = before.find((r) => r.id === history.previous?.review);
function writeReview(event, reuse) {
  if (reuse && prior.body.trim() === body.trim()) return prior;
  return postWithRecovery({
    event,
    body,
    headSha,
    bot: history.bot,
    list,
    checkSnapshot,
    prior: reuse ? prior : undefined,
    post: () =>
      reuse
        ? api("PUT", route + "/reviews/" + prior.id, { body })
        : api("POST", route + "/reviews", { commit_id: headSha, event, body }),
  });
}

let { event, reuse } = plan;
let review;
try {
  review = await writeReview(event, reuse);
} catch (error) {
  // Retry formal approval on each run in case the repository now allows it.
  if (reuse || event !== "APPROVE" || !/not permitted to approve/i.test(error.message)) throw error;
  warn(
    TITLE,
    'This token may not approve pull requests (enable "Allow GitHub Actions to create and approve pull requests" ' +
      "or use an App); using a comment instead."
  );
  checkSnapshot(list());
  event = "COMMENT";
  reuse = plan.reuseFallback;
  review = await writeReview(event, reuse);
}
setOutput("event", reuse ? "" : event);
setOutput("review-url", review.html_url ?? "");
if (reuse) summary("Existing review retained; no duplicate posted.");
else summary(`Posted ${event}: ${review.html_url ?? ""}`);

// Cleanup is best-effort: a failure here never un-posts the review.
try {
  // PullRequestReview implements Minimizable: it has isMinimized and is a valid minimizeComment subject.
  const [owner, name] = repo.split("/");
  const query = `query($owner: String!, $name: String!, $pr: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $pr) {
      headRefOid baseRefName
      reviews(last: 100) { nodes { id databaseId submittedAt state isMinimized viewerDidAuthor body } } } } }`;
  const pullRequest = JSON.parse(
    run("gh", [
      "api",
      "graphql",
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `pr=${pr}`,
      "-f",
      `query=${query}`,
    ])
  ).data.repository.pullRequest;
  const expectedBase = baseRef;
  const nodes = pullRequest.reviews.nodes;
  const keepId = review.node_id;
  if (pullRequest.headRefOid !== headSha || (expectedBase && pullRequest.baseRefName !== expectedBase)) {
    warn(TITLE, "PR head or base changed before cleanup; leaving older reviews untouched.");
  } else if (!hasReviewOrder(nodes, keepId)) {
    warn(TITLE, "Could not establish review order for cleanup; leaving older reviews untouched.");
  } else {
    // An approval this token could only post as a comment still clears its earlier block; a
    // comment-mode review never does.
    if (plan.event === "APPROVE" && event === "COMMENT") {
      for (const node of staleBlockingReviews(nodes, keepId)) {
        api("PUT", `repos/${repo}/pulls/${pr}/reviews/${node.databaseId}/dismissals`, {
          message: "Superseded by a newer Pi review.",
          event: "DISMISS",
        });
      }
    }

    const mutation = `mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { clientMutationId } }`;
    const old = reviewsToCollapse(nodes, keepId, { event, plannedEvent: plan.event, partialDiff });
    for (const node of old) run("gh", ["api", "graphql", "-f", `id=${node.id}`, "-f", `query=${mutation}`]);
    if (old.length) summary(`Collapsed ${old.length} superseded review(s).`);
  }
} catch (error) {
  warn(TITLE, `Could not clean up older reviews: ${error.message}`);
}

if (plan.event === "REQUEST_CHANGES") {
  const message = `Changes requested: ${plan.state.open.length} blocking. ${review.html_url ?? ""}`;
  if (env("PI_FAIL_ON_BLOCK") === "true") fail(TITLE, message);
  warn(TITLE, message);
}
