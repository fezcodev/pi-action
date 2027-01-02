# pi-action

Run the [Pi](https://github.com/earendil-works/pi-mono) coding agent headlessly in GitHub Actions,
with all model traffic going through a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) gateway you run.

A generic, skill-driven replacement for `anthropics/claude-code-action@v1`. Behavior lives in
reviewable `SKILL.md` files in the calling repo, not in action config. Every run uploads a full
JSONL session transcript.

## Quick start

```yaml
jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: fezcodev/pi-action@v1
        with:
          skill: .github/skills/pr-review
          prompt: 'Review this PR per the skill.'
          tools: read,bash
          cliproxyapi-api-key: ${{ secrets.CLIPROXYAPI_API_KEY }}
          cliproxyapi-base-url: ${{ vars.CLIPROXYAPI_BASE_URL }}
          app-client-id: ${{ vars.PI_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.PI_APP_PRIVATE_KEY }}
```

Runs on `ubuntu-latest`; the gateway must be reachable from the runner. Comments and reviews post as
your App's `<app-slug>[bot]`, or `github-actions[bot]` without one (see [Bot identity](#bot-identity)).

## PR review

`fezcodev/pi-action/pr-review@v1` posts one review per push: an approval for a clean PR, or
"request changes" with `path:line` findings. Older Pi reviews on the PR are collapsed so only the
newest stays expanded. Copy [`examples/workflows/pi-review.yml`](examples/workflows/pi-review.yml)
into `.github/workflows/`:

```yaml
- uses: actions/checkout@v4
  with:
    persist-credentials: false
- uses: fezcodev/pi-action/pr-review@v1
  with:
    cliproxyapi-api-key: ${{ secrets.CLIPROXYAPI_API_KEY }}
    cliproxyapi-base-url: ${{ vars.CLIPROXYAPI_BASE_URL }}
```

The example's job runs on same-repo, human-authored PRs only, reruns when a PR is retargeted, and
cancels a superseded run. To share one review setup across an organization's repos, wrap this job
in a reusable workflow in a repository of your own and keep your defaults there.

- **Models:** `cpa/gpt-6.3-astra`, falling back to `cpa/claude-opus-5-6` on quota exhaustion or an
  unavailable model, with `thinking: medium`. Out of quota on both posts nothing and exits 0.
- **The agent never writes to GitHub, or to disk.** The action prefetches the PR's metadata, diff,
  earlier reviews and conversation comments into files; the agent reads those and the checkout with
  read-only tools (`read,grep,find,ls`) and returns a verdict with structured findings. A deterministic
  step renders at most one new review, pinned to the reviewed commit. With no `write` or `bash`, prompt-injected PR
  text cannot alter that step or reach the gateway key.
- **Drafts** are reviewed like any other PR. With `review-drafts: false` they wait: a run on a draft posts nothing
  and passes, and marking the PR ready starts the review. Keep `ready_for_review` among the workflow's `types`.
  To get a waiting draft reviewed now, re-run its newest run (`gh run rerun <id>`). The setting does not touch a
  workflow that the PR itself did not start and that passes `pr-number`.
- **Reviews the commit on disk.** When the PR's head has moved past the checked-out `head-sha` (a
  push mid-run, or re-running an old workflow), the run skips and the newer push's run reviews it.
- **Identity:** `github-token` (default `GITHUB_TOKEN`, `github-actions[bot]`) or an App via
  `app-client-id` / `app-private-key`. `GITHUB_TOKEN` can only approve when the repo enables
  *Settings → Actions → General → Allow GitHub Actions to create and approve pull requests*; without
  it an approval is posted as a comment and this identity's earlier "changes requested" is dismissed
  instead, so a fixed PR is never left blocked.
- **Trust model: same-repo PRs only.** Run it on `pull_request`, never on `pull_request_target` with
  the PR's code checked out. The agent can read its own environment, so a prompt-injected PR can get
  the gateway key into what the model sees. The runner redacts the key and the agent's token from the
  transcript, outputs and summary, and the post step refuses a body containing either, but a model
  can re-encode a value it has seen. Under `pull_request` that adds no exposure: fork PRs get no
  secrets, and a same-repo author can already read them by editing a workflow.
- **`mode: comment`** posts the same review as a plain comment that never approves or blocks.
- **One current review.** Clean approvals say “✅ No blocking issues.” Only concrete failures
  introduced or worsened by this PR belong in a change request. Findings have stable numbers,
  links to code and a proposed fix. No optional tasks or review history in the conversation.
  Unchanged blockers keep the existing review. Pi refreshes its code links, model label, run
  link and hidden checkpoint in place. If GitHub still denies formal approval for the same
  head, Pi reuses its fallback comment. The `event` output is empty on reuse. Changed
  findings and approvals on new commits get fresh reviews. Superseded reviews by the same bot
  are minimized as outdated on a best-effort basis, not deleted. Partial reviews cannot approve
  or hide prior findings, and the next review reads the whole diff again. Comment mode leaves active formal blocks alone.
- **Very large pull requests.** GitHub gives no diff of a pull request over 20,000 lines. The action then asks for
  the same diff between the two commits, so the review is complete. Only if GitHub refuses that too is the
  review partial, made from the patches of the single files.
- **Scope.** Both actions use [the same review contract](pr-review/contract.md). After a full pass,
  read the delta and check each outstanding finding. After `round-cap` (default 3), focus on
  verification and suggest a different approach once for persistent blockers. Fall back to a full
  pass on retargets, changed base SHA, missing comparison, or legacy reviews without checkpoints.
  A same-head rerun does not advance the round. An unaccounted-for open finding invalidates
  that model's result. Resolutions need a file, line and evidence addressing the original failure.
  Line shifts retain IDs. A reported material trigger change gets a fresh number, so dismissing
  an older number cannot hide the new failure. A distinct cause requires a new key as well.
  Exact dismissed keys are rejected; identifying a paraphrase or judging
  causality still requires the reviewer.
- **What blocks.** Every finding states facts: the steps that lead to it, what must also be true by bad
  luck or bad intent (rare input or setup, timing, a failure elsewhere, old state, an attacker), and what
  is lost. Code decides from them, not from a severity. A failure in ordinary use always blocks. One that
  needs two of those kinds at once never does. One that needs a single kind blocks only for data loss, a
  security hole or a wrong action that cannot be undone. This holds in every round, for earlier blockers too, by
  the facts first recorded for them. `pr-review` follows the same rule, though it was tested with `pr-review-fusion` only.
- **True, but not work for this PR.** Findings below that bar are not in the review, and it does not say that there
  are any. The run's summary lists them with the place and what goes wrong, and the hidden checkpoint keeps them from being raised again.
- **Remove before repair.** A new blocker in a file that already drew one, or in code added since a
  review asked for changes, first asks whether that code can be removed or simplified.
- **Growth alarm.** The checkpoint keeps the added lines of product code (no tests, docs or generated
  files) of the first review. When a blocked PR has grown by half and by at least 50 lines, the review
  tells the author to stop and let the owner choose: accept, simplify or remove. It does not block by itself.
- **Seeing a block in the checks.** The check passes when Pi requests changes, with a warning
  annotation. `fail-on-block: true` makes it fail instead. A red check stays red after a dismissal until
  the review workflow runs again on the PR, so it is off by default.
- **CI evidence:** give the workflow `checks: read` to include completed check names, conclusions
  and timestamps for this exact head. Pi gets no job logs. Checks still running at snapshot time
  are absent; missing permission is nonfatal. In the same repository this uses the workflow
  token in prefetch, independently of the App used for posting. Cross-repository reviews use
  the supplied token. For cross-repository App reviews, checks are off by default. Set
  `app-checks-read: true` only if the installation already has Checks read access; otherwise
  token creation will fail. This adds checks to the read token (also used by optional Bash),
  not the posting token. CI is evidence for covered behavior, not an automatic approval.
- **Output format:** every reviewer and verifier receives the contract inline. For malformed
  JSON with an explicit verdict, the runner can make one tool-free formatting attempt (same
  model, at most 60 seconds within the remaining turn and timeout budget). It cannot change
  the verdict. Invalid decisions still stop publication.
- **Repo guidance:** pass inline `instructions` directly in the workflow, point `instructions-file`
  at a markdown file on the base branch (fails if explicitly set and missing), or leave
  `instructions-file` unset to auto-load `.github/pi/review.md` when present on the base branch.
  When both a file and inline `instructions` are present, inline `instructions` are appended after
  the file. The skill reads this alongside `AGENTS.md`/`CLAUDE.md`. `dry-run: true` writes the
  planned review to the step summary instead.

### Leaving a finding as it is

Fix a finding and push, or say in a PR comment why it stays, one line for each:

```text
Left finding 2 as it is: it only happens if two reviews start in the same second, and running it again fixes it. (Written by the agent.)
```

The next review counts that finding as settled. It neither raises it again nor answers the comment, unless
a later change makes a different failure of it, which gets a new number. The comment needs a reason, a number
that a review gave before the comment was written or last edited, and an account with write access: a personal token acts as its owner, so an agent says that it wrote it. Pi does not judge the
reason. `@pi dismiss 2 <reason>` does the same, also for `1, 3` or `all` of the last review.

A comment starts no review by itself, so the block on GitHub stands until the next one. Dismissing the
review on GitHub ends it at once, and settles all of its findings. Nothing here
waives other checks, authorizes merging or counts as human approval. Use one review workflow per identity
and PR; switching bots starts new history.

**For tools that show reviews:** the hidden checkpoint at the end of a review (`<!-- pi-review-v1:… -->`, base64 JSON)
has the `open` and the `dismissed` findings, each with its `id`, `title` and `consequence` (`data-loss`, `security`,
`wrong-action` or `other`). Trust it only in a review by your review bot.

## PR review fusion

`fezcodev/pi-action/pr-review-fusion@v1` runs multiple gateway models in parallel (default
`cpa/claude-opus-5-6` at `thinking` high and `cpa/gpt-6.3-astra` at medium, each falling back to the other
on quota cooldown via `|` per-slot fallbacks) in separate read-only sessions on one runner, then
synthesizes their findings into a single review. Copy
[`examples/workflows/pi-review-fusion.yml`](examples/workflows/pi-review-fusion.yml) into
`.github/workflows/`:

```yaml
- uses: actions/checkout@v4
  with:
    persist-credentials: false
- uses: fezcodev/pi-action/pr-review-fusion@v1
  with:
    cliproxyapi-api-key: ${{ secrets.CLIPROXYAPI_API_KEY }}
    cliproxyapi-base-url: ${{ vars.CLIPROXYAPI_BASE_URL }}
```

- **Independent parallel passes:** each reviewer runs with its own `HOME` and temp directory to
  prevent cache and output collisions (same runner/OS user, not a filesystem sandbox); reviewers
  after the first receive a deterministically reordered active patch so they do not fixate on the
  same first file. Reviewers alternate between tracing caller behavior and state transitions.
- **Short-circuit fast path:** unanimous clean approvals skip synthesis completely (zero judge
  calls). A surviving reviewer can post if another slot fails to run or exhausts quota. Malformed
  reviewer answers get one independent retry of that slot within its remaining turns and time.
  This is separate from tool-free JSON formatting. An invalid answer followed by a failed retry,
  or an attempted approval replacing an invalid change request, stops publication. A malformed
  verifier answer gets the same bounded retry on the same candidates without re-running reviewers.
- **Skeptical verifier synthesis:** when 2+ reviewers survive and at least one raises a
  blocker, `judge-model` (default `cpa/claude-opus-5-6`, falling back to `cpa/gpt-6.3-astra`)
  verifies the anonymized reports against the checkout using the same evidence threshold for
  single-reviewer and consensus findings. If the judge exhausts quota, respect
  `on-rate-limit` rather than publishing one incomplete candidate.

### The checklist reader

The first review of a pull request has a third reader beside the two. It first writes down six to ten things that a user would
try, then follows each one through the code. In a test on 45 old pull requests, reviews then blocked 90 ordinary bugs instead of
81, without more needless blocks. It costs about $0.90 more for that review, at list price, and hardly any time.

- **Settings:** `cpa/claude-opus-5-6` at medium thinking, falling back to `cpa/gpt-6.3-astra`, at most 120 turns. It gets the copies
  of other programs too. `models`, `thinking`, `tools` and `max-turns` do not change it; `timeout-minutes` holds for it as well.
- **Only the first review.** That is one on a pull request where no Pi review stands yet, of any kind: an approval, a dismissed or a
  partial one, or one by an older version. So it does not run after a push, when a reviewed draft is marked ready, or when
  the same commit is reviewed again. A run that posted nothing, because it failed, was cancelled, skipped a draft or ran dry, was no
  review: the next one is still the first. A first review with an incomplete diff has the reader; the complete one after it does not.
- **It can only add.** If it fails or runs out of quota, the review is that of the two others, and the run's summary says so. The same
  holds if only its findings needed the verifier, and the verifier fails.
- **Its notes.** Asked for in the answer, the list was never made, so it goes into a file. The reader has one tool for it that
  replaces the text of this one file, at most 20 KB. It has no other way to write. The file is deleted when the reader ends; the transcript shows it.
- **Switch it off** with `checklist-reader: false`.

### Programs beside the repository

Some bugs rest on how another program behaves: the library you call, the server you talk to, your other repository. Name
those programs, and all reviewers and the verifier get a read-only copy of each, with one more rule: when the change
depends on such a program, open it and check. In a test on 42 old pull requests this found 27% more ordinary bugs without
more needless blocks, for about $0.50 and 45 seconds more per review.

```yaml
    programs: |
      acme/engine@latest | the engine that runs our jobs
      acme/mono@pinned:package.json:"@acme/client": | the client library | README.md packages/client
      acme/protocol | the protocol both sides speak
```

One program per line: `owner/name@version | what it is | only these paths`. The last two parts are optional. Lines that
start with `#` are ignored.

| Version | Copy of |
|---|---|
| none | the newest commit of the main branch |
| `@latest` | the newest release tag like `v1.2.3`, never a candidate |
| `@v1.2.3` | this tag |
| `@pinned:<file>:<text>` | the release that the checkout names: the first version number after `<text>`, on the same line of `<file>` |

- A step before the reviewers fetches the copies without history and writes an index that says what lies where in which
  version. Links, binaries, lockfiles and files over 1 MB are left out. Nothing in a copy is run, and its `AGENTS.md`,
  skills and settings are text like any other.
- A copy that cannot be fetched never fails a review. The run's summary names it, and the index tells the reviewers.
- Each run fetches anew: about 5 seconds for six programs of 80 MB together.

**Private programs.** A review of a private repository can also get copies of other private ones:

```yaml
    private-programs: |
      acme/server | the server behind this app
    private-programs-keys: |
      acme/server ${{ secrets.READ_SERVER_KEY }}
```

The key is a read-only [deploy key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)
of that one repository, its private half in base64 on one line (`base64 -w0`). An organization has to allow deploy keys first.

- **Never for a public repository.** What a review says there, anyone can read. The action asks GitHub, and fetches private
  copies only if both the reviewed repository and the one the run belongs to are `private`. If it cannot tell, it refuses.
  `programs` is always fetched without any credential, so a private repository in that list is just a missing copy.
  Store no key in a public repository all the same.
- **The key stays in the step that fetches.** It goes from there into an ssh-agent that ends with the fetch, never into a
  file, and no step with an agent or a model has it.
- **Who can reach it:** whoever can push a branch to the repository that holds it, because a pull request can change the
  workflow. Fork pull requests get no secrets. So give a repository only the keys whose code all its writers may read.
- Text from a copy can be quoted in the review and in the transcripts.

### Replay historical changes

See [backtesting](backtest/README.md) for offline SHA previews, scripted lifecycle tests and
explicit opt-in model runs on historical snapshots. The CLI never invokes the GitHub publisher.

## Issue triage and draft fixes

Two packaged sub-actions ship their own skills, so every repo gets the same behavior from a short
workflow. See [`examples/workflows/pi-issues.yml`](examples/workflows/pi-issues.yml).

| Action | When | What lands |
|---|---|---|
| `fezcodev/pi-action/issue-triage@v1` | A human opens an issue (or manual dispatch) | Existing labels, one triage comment edited in place, at most `max-new-issues` follow-up issues |
| `fezcodev/pi-action/issue-fix@v1` | A human adds `pi:fix` | A **draft** PR from `pi/issue-<n>` against the default branch, or a comment explaining why not |

The triage comment covers root cause with `file:line` evidence, which shipped `release/*` lines are
affected, related issues and PRs, a suggested fix, and a Mermaid diagram when a flow is worth drawing.
It ends with a fix-candidate verdict and suggests `pi:fix` for good candidates.

How the limits hold:

- **The agent never writes to GitHub.** It runs with a read-only App token and no push credentials,
  and leaves files in an output directory. A deterministic step applies them with a separately
  minted write token.
- **Draft only.** The apply step is the only thing that opens PRs, always with `draft: true`, and it
  verifies the result. Nothing in either action marks a PR ready. A developer reviews, takes over,
  and marks it ready; merging still needs code-owner approval.
- **No bloat.** Bot-created issues (Sentry, Dependabot, Pi's own follow-ups) are never triaged. Labels
  must already exist. Follow-ups are capped and never duplicate an open issue's title. One comment
  per issue per action, edited in place. At most one open Pi draft per issue.
- **Bounded fixes.** Changes over `max-changed-files` / `max-changed-lines`, binaries, or anything
  under `forbidden-paths` (default `.github/`) are refused with an explanation. The App has no
  `workflows` permission, so workflow edits cannot be pushed anyway.

Repos can add `.github/pi/triage.md` or `.github/pi/fix.md` with local guidance; the skills read
them, along with `AGENTS.md`/`CLAUDE.md`. `dry-run: true` on either action writes the planned result
to the step summary instead of GitHub.

Onboarding a repo: install your Pi App on it, give it `PI_APP_CLIENT_ID` / `PI_APP_PRIVATE_KEY`,
a `CLIPROXYAPI_API_KEY` secret and a `CLIPROXYAPI_BASE_URL` variable, create the `pi:fix` label (and optionally
`pi-draft` for the PRs), and add the workflow. The App needs issues and contents write; see
[docs/BOT-IDENTITY.md](docs/BOT-IDENTITY.md).

## Models and the gateway

Pi talks to [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) through the
[`@hank-warren/pi-cliproxyapi-provider`](https://www.npmjs.com/package/@hank-warren/pi-cliproxyapi-provider)
extension, registered as provider `cpa`. There is no direct Anthropic or OpenAI path: the runner
clears ambient `ANTHROPIC_*`/`OPENAI_*` credentials, and `model` must be a gateway model
(`cpa/<id>`; a bare id gets the prefix). Claude models go out as native Anthropic Messages.

- **Key:** `cliproxyapi-api-key` is a CLIProxyAPI client key. Use one key per consumer so gateway
  usage is attributable.
- **URL:** `cliproxyapi-base-url` is required and has no default. GitHub-hosted runners need a
  publicly reachable endpoint (e.g. a Cloudflare tunnel); self-hosted runners can use an internal URL.
- **Context window** comes from the provider's model metadata. Claude Code's `[1m]` selector does not
  exist in pi and is rejected.

Before pi starts, the runner fetches the gateway's `/models` and seeds the extension's model
snapshot. A cold runner otherwise has no snapshot: the extension registers a placeholder and refreshes
in the background, which a one-shot run never waits for, so the model resolves as an unknown custom id
and Claude goes out over `openai-completions` instead of `anthropic-messages`. The same request fails
the step early, with a clear message, on a rejected key, an unreachable gateway, or a model the
gateway does not serve. CI checks that the pinned extension still reads the snapshot from the path
the runner writes.

## Inputs

| Input | Default | Description |
|---|---|---|
| `prompt` | — | Instruction text. Mutually exclusive with `prompt-file`. |
| `prompt-file` | — | Path to a file containing the prompt. |
| `skill` | — | Skill file or directory, **one path per line**. Ambient discovery is off; only these load. |
| `append-system-prompt` | — | Text appended to the system prompt. |
| `model` | `cpa/claude-opus-5-6` | Gateway model, `cpa/<id>`. |
| `fallback-models` | — | Ordered fallback models, comma- or newline-separated. See [Model fallback](#model-fallback). |
| `thinking` | — | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `message-threads` | `false` | `true` sends Claude turns as Anthropic message threads (only new messages per request). Needs CLIProxyAPI v8.0.76+. Needs `pi-cliproxyapi-provider` 0.6.0+. A checkout's `.pi/settings.json` `pi-cliproxyapi-provider.messageThreads` overrides it. If the provider rejects its settings, the step fails with its reason. |
| `tools` | — | Comma-separated tool allowlist. Empty means Pi's default toolset. |
| `max-turns` | `25` | Assistant turn cap. Exceeding it **fails the step**. |
| `timeout-minutes` | `20` | Wall-clock limit. |
| `on-rate-limit` | `fail` | `fail` or `skip`. What to do when every gateway credential for the model is in quota cooldown. |
| `cliproxyapi-api-key` | — | **Required.** CLIProxyAPI client key. |
| `cliproxyapi-base-url` | — | **Required.** Gateway base URL, including `/v1`. |
| `app-client-id` | — | GitHub App Client ID. When set, the agent posts as `<app-slug>[bot]`. See [docs/BOT-IDENTITY.md](docs/BOT-IDENTITY.md). |
| `app-private-key` | — | GitHub App private key. Required with `app-client-id`. |
| `app-permission-contents` | `read` | Contents permission of the minted App token. Empty omits it. |
| `app-permission-issues` | `read` | Issues permission of the minted App token. Empty omits it. |
| `app-permission-pull-requests` | `write` | Pull requests permission of the minted App token. Empty omits it. |
| `app-repositories` | — | Repositories the minted App token may access (names within the owner, comma- or newline-separated). Empty keeps every repository the App is installed on. |
| `github-token` | — | Explicit `GH_TOKEN` for the agent. Mutually exclusive with `app-client-id`. |
| `working-directory` | `.` | Directory the agent runs in. |
| `pi-version` | `1.6.0` | Pinned Pi version. |
| `provider-extension-version` | `0.6.0` | Pinned `@hank-warren/pi-cliproxyapi-provider` version. |
| `upload-transcript` | `true` | Upload the JSONL transcript as an artifact. |
| `transcript-name` | `pi-session` | Artifact name. |

## Outputs

| Output | Description |
|---|---|
| `result` | Final assistant message text. |
| `model-used` | The model that produced the result (or the last one tried). |
| `turns` | Assistant turns used. |
| `transcript` | Path to the raw JSONL transcript on the runner. |
| `rate-limited` | `true` when the run stopped because the gateway's credentials for the model (and every fallback) were in quota cooldown. |
| `bot-identity` | Login the agent posted as: `<app-slug>[bot]`, or `github-actions`. |

## Bot identity

Like `claude-code-action` posting as `claude[bot]`, this action posts as its own App, `<app-slug>[bot]`,
when given one:

```yaml
- uses: fezcodev/pi-action@v1
  with:
    app-client-id: ${{ vars.PI_APP_CLIENT_ID }}
    app-private-key: ${{ secrets.PI_APP_PRIVATE_KEY }}
```

The action mints the installation token itself and exposes it to the agent as `GH_TOKEN`, and sets
the agent's git author/committer to the bot. Without an App the agent uses the caller's `GH_TOKEN`
(`github-actions[bot]`), or pass `github-token` explicitly.

This matters once more than one agent submits **reviews**: GitHub tracks review state per identity,
and every workflow using `GITHUB_TOKEN` is the same identity, so verdicts overwrite each other and
the last job to finish wins. Comments are unaffected.

One-time setup is in [docs/BOT-IDENTITY.md](docs/BOT-IDENTITY.md); the exact App settings are
recorded in [`app-manifest.yml`](app-manifest.yml).

## Model fallback

```yaml
- uses: fezcodev/pi-action@v1
  with:
    model: cpa/claude-opus-5-6
    fallback-models: cpa/gpt-6.3-astra
    # ...
```

The action walks the chain `model`, then `fallback-models` in order:

- **Before running**, a model the gateway's `/models` does not list gets a warning but is still
  tried. CLIProxyAPI hides a model while it has it suspended or cooling down on every credential, and
  only a request through it clears that, so skipping unlisted models could pin a chain to its
  fallback indefinitely. A model the gateway really cannot serve fails on its first request and falls
  back as below.
- **After a run**, if it ended because the model could not answer, the next model gets a fresh run:

  | Gateway response | Meaning |
  |---|---|
  | `429 model_cooldown` | quota exhausted on every credential for the model |
  | `400 model_not_found` ("unknown provider for model") | the gateway cannot route the model |
  | `503 auth_unavailable` / `auth_not_found` ("no auth available") | no usable credential |

  Any other failure (turn cap, a different model error, a crash) ends the step without fallback.

Fallback restarts the task from scratch on the next model; it does not continue the previous model's
partial run. Keep posting as the skill's last step so a run that dies before it leaves nothing to
duplicate. `timeout-minutes` is one budget for all attempts, `max-turns` applies per attempt, and the
step summary lists what happened to each model. Each attempt's agent sees its bare model id as `PI_MODEL_ID` (e.g. `gpt-6.3-astra`), so a
skill can sign its output with the model that actually answered:
`*Automated review by Pi - $PI_MODEL_ID*`. The same skill and tools work across Claude
(`anthropic-messages`) and GPT (`openai-responses`) models; expect somewhat different output.

## Running out of quota

Quota exhaustion is not the same failure as a broken action, and a workflow that cannot tell them
apart teaches people to ignore red builds.

When every gateway credential for a model is cooling down, CLIProxyAPI answers 429 `model_cooldown`
("All credentials for model X are cooling down"); upstream subscription wording can also pass
through. Pi auto-retries a 429 (3 attempts with 2/4/8 s backoff), so exhaustion lands as the run's
final assistant message ending on that error. This action matches the wording on the run's **final**
error only: a 429 that a retry recovered from is not exhaustion. Retries are not agent turns and do
not spend `max-turns`, and quota is reported ahead of the timeout and turn cap, so a run killed while
waiting out a quota retry is reported as out of quota, not hung. The step summary shows the retry count.

With `on-rate-limit: skip` the step exits 0, emits a warning annotation, and sets
`rate-limited: true`:

```yaml
- uses: fezcodev/pi-action@v1
  id: pi
  with:
    on-rate-limit: skip
    # ...

- name: Note the skip
  if: steps.pi.outputs.rate-limited == 'true'
  run: gh pr comment "$PR" --body 'Automated review skipped — model quota exhausted.'
```

Detection is deliberately narrow: any other failure still fails the step, even under `skip`. That
includes a run whose last assistant message ended on a model error: pi exits 0 in that case, and the
action fails the step anyway.

## Isolation guarantees

Every run is invoked with discovery disabled and resources passed explicitly:

- `--no-extensions` + an explicit `--extension` for the gateway provider only
- `--no-skills` + explicit `--skill` paths (both flags preserve explicitly-passed paths)
- `--no-prompt-templates`, `--no-context-files`, `--no-mcp`, `--no-session`
- `PI_CODING_AGENT_DIR` pointed at a scratch directory, so no stored `~/.pi` state applies
- Gateway connection settings passed as `CLIPROXYAPI_*` env vars, which override any
  `pi-cliproxyapi-provider` config file on a self-hosted runner

## Migrating from claude-code-action

| claude-code-action | pi-action |
|---|---|
| `prompt` | `prompt` |
| `claude_args: --max-turns N` | `max-turns: N` |
| `claude_args: --model X` | `model: cpa/X` |
| `claude_args: --allowedTools` | `tools` |
| `anthropic_api_key` / `CLAUDE_CODE_OAUTH_TOKEN` | `cliproxyapi-api-key` |
| `github_token` | `github-token` |
| Claude GitHub App (`claude[bot]`) | `app-client-id` + `app-private-key` (`<app-slug>[bot]`) |
| built-in PR comment posting | do it in the skill, via `gh` |

The last row is the real work in a migration. `claude-code-action` posts PR comments and reviews
natively; here the skill does it explicitly with the `gh` CLI. More verbose, more auditable, and the
posting behavior is reviewed as markdown alongside everything else.

## Known gaps

- **Gateway is a single point of failure.** A CLIProxyAPI or tunnel outage fails every run. Keep
  agent jobs out of required checks until that is acceptable.
- **Tunnel timeout.** Cloudflare returns 524 when a proxied request sends no response bytes for
  ~100 s. Pi streams, so this only bites a stalled upstream; self-hosted runners can use an internal
  URL to avoid the edge.
- **Pinned versions are load-bearing.** Bump `pi-version` and `provider-extension-version`
  deliberately; CI fails a provider bump that moves the snapshot path.

## Development

```bash
node --check runner.mjs
```

CI runs a syntax check, an action.yml wiring check, the gateway-only env guard and the provider
snapshot contract check on every push. The end-to-end smoke test is `workflow_dispatch` only, because
it spends real quota.

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and releases, and [SECURITY.md](SECURITY.md) to
report a vulnerability.
