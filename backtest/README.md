# Historical fusion replay

Use Node 22+, Git, and a **local checkout containing the historical objects**. No checkout, fetch,
installation, model call or GitHub write is performed by default. `--pr` uses `gh` to read the
commit list. Use `--fixture` if the original branch has been rewritten or the list is truncated.
Run from the pi-action root:

```bash
# Preview a commit against its first parent, or a PR snapshot against an explicit base.
node backtest/cli.mjs --checkout ../project --sha abc1234
node backtest/cli.mjs --checkout ../project --base abc1234 --sha def5678

# Inspect the sequence through a particular SHA (omit --sha to include the whole PR).
node backtest/cli.mjs --checkout ../project --repo owner/project --pr 42 --replay --sha def5678

# Offline regression test: actual historical Git patches, scripted answers, no gateway.
node backtest/cli.mjs --checkout ../pi-extensions --fixture backtest/fixtures/110.json
node backtest/cli.mjs --checkout ../pi-extensions --fixture backtest/fixtures/110.json --scenario picker
node backtest/cli.mjs --checkout ../computer-use-bridge --fixture backtest/fixtures/20.json
node backtest/cli.mjs --checkout ../computer-use-bridge --fixture backtest/fixtures/29.json
node backtest/cli.mjs --checkout ../computer-use-bridge --fixture backtest/fixtures/29.json --scenario dismissal
```

A preview reports patch sizes and files, not verdicts. Without answers there is no incremental
baseline; previews show full patches. `--replay --base SHA --sha SHA` walks first parents; `--pr`
without `--replay` selects a single snapshot. PR mode defaults to the first commit's first parent.
Use the original `--base` for non-linear history. Diffs use the merge base; snapshots show the
head tree, not a synthetic GitHub merge. These are commit snapshots, not push boundaries.

## Running models (uses gateway quota)

Add `--live` to any command above to run the actual `pr-review-fusion/fusion.mjs` and shared
review contract, validation, lifecycle and publication planner. Requires `tar`, the same `pi`
CLI on PATH and provider extension as the action, `PI_ACTION_EXTENSION_DIR` (the directory
containing the provider's `node_modules`), `PI_ACTION_CPA_BASE_URL` and `PI_ACTION_CPA_API_KEY`
in the environment. `--models` accepts the action's slot syntax. `--cap` sets the round cap.

Only use trusted repositories on an isolated runner with no other sensitive files or credentials.
The model has read tools, not a filesystem sandbox. Each round uses a temporary `git archive`
export (no Git history; submodules and export-ignored files are not materialized). The model gets
base-commit `.github/pi/review.md` if present, not today's PR description, live discussion,
fixture expectations or future review results. Replay uses **its own** previous findings and any
explicit fixture decisions, not the original bot's history. Missing contemporaneous intent and
later base advances can change the result. The CLI does not run the apply step or pass a GitHub
token to fusion. Store reports privately; they can describe repository code.

## Resuming

Live runs print a private checkpoint path on stderr. Set `--checkpoint FILE` to choose a new
file (also enables this in scripted mode). Use a private directory outside the checkout. To
resume, repeat the command with `--resume FILE` instead of `--checkpoint FILE`. Each completed
round atomically saves its row and review state. Only an interrupted round is repeated. Earlier
expectation failures still count. Don't edit the file, share it or run concurrent writers.
Inputs, SHAs, mode, fixture and review sources must match. Use the same provider and runtime;
external model revisions and gateway settings are not pinned by the checkpoint.

## Fixtures and scoring

`fixtures/110.json` is a scripted lifecycle scenario, not recorded model output. Provide `base`,
`repo`, and ordered `rounds` with `head`. A `script` defaults to carrying forward all open issues;
provide `findings`, `fixed`, and optionally `step` to model changes. Alternatively `result` takes
a full [review answer](../pr-review/contract.md). `--live` ignores scripted answers. For simulated
human decisions set `maintainers` to an array of logins, `at` on each round to its ISO submission
time, and `comments` on the round consuming them to records with `id`, `author`, `author_type`,
`created_at`, `updated_at`, `body`. No live permissions are consulted for fixture identities.

`descriptions` contains timestamped summaries of PR intent (`at`, `body`). On each round the
latest eligible summary and comments created and last edited by `at` are supplied, not future
edits. Supply `checks` on that round with `head_sha`, `name`, `completed_at` and `conclusion`.
Only completed results on the exact SHA by the cutoff count. Without a cutoff this context is
omitted. The included fixtures use the original review submission times as approximations;
checks that finished during review may therefore be visible. These are curated descriptions,
not verbatim transcripts. Historical lockfiles are available in the export, not an installation.

`--scenario NAME` selects a fixture variant. Its rounds inherit a one-based `from` round and
override selected fields. The dismissal scenario adds a simulated human decision on the same
head after a later description edit. It fails if the command did not actually dismiss a finding.
The picker scenario isolates the async menu regression. The seven-round #110 script recreates
historical decisions; its live expectations additionally require spotting the picker regression
and do not reward approving a head where that bug persists.

Output is JSON. Each `expect` property must equal the matching row field. Each `evidence` regex
must match at least one finding's title, cause or impact. `exclude` patterns must not match.
`liveExpect` and `liveEvidence` override the corresponding assertions for model runs. A mismatch sets exit status 1 and lists
failures on that row. These checks are smoke tests, not semantic recall estimates. Compare reports
from different revisions using the same fixture and model settings; inspect the actual findings,
not just counts. Live output includes the model label, reviewer turns (not judge turns) and elapsed
milliseconds. Neither preview nor scripted replay measures model quality.
