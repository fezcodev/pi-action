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
node backtest/cli.mjs --checkout ../computer-use-bridge --fixture backtest/fixtures/29.json --scenario seeded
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
Use `--judge-model MODEL` with `--live` to pin the verifier without judge fallbacks. This leaves
reviewer slots untouched. Each row reports `judgeUsed` separately (null if synthesis was skipped).
The default verifier is claude-opus-5-5 with gpt-6.2-sol fallback.

Only use trusted repositories on an isolated runner with no other sensitive files or credentials.
The model has read tools, not a filesystem sandbox. Each round uses a temporary `git archive`
export (no Git history; submodules and export-ignored files are not materialized). The model gets
base-commit `.github/pi/review.md` if present, not today's PR description, live discussion,
fixture expectations or future review results. Replay uses **its own** previous findings and any
explicit fixture decisions, not the original bot's history. Missing contemporaneous intent and
later base advances can change the result. The CLI does not run the apply step or pass a GitHub
token to fusion. Store reports privately; they can describe repository code.

## Comparing judges on identical candidates

Run the same live command twice, changing only the judge, checkpoint and archive flag:

```bash
# Use a new directory outside the checkout; these files contain review text and historical state.
pair=$(mktemp -d)
args=(--live --github-descriptions --fixture backtest/fixtures/20.json --checkout ../computer-use-bridge)
node backtest/cli.mjs "${args[@]}" --judge-model claude-opus-5-5 --save-candidates "$pair/input" --checkpoint "$pair/a.json"
node backtest/cli.mjs "${args[@]}" --judge-model gpt-6.2-sol --from-candidates "$pair/input" --checkpoint "$pair/b.json"
```

Only reuse trusted archives. Each snapshot pins reviewer outputs and **prior** review history;
the judge sees neither the other judge's decision for this head nor future snapshots. Compare
`candidateDigest` on each pair. The second run uses zero reviewer turns. Unanimous approvals
and single-survivor decisions still skip synthesis. With `frozenHistory: true` the rows are
independent alternatives on the first judge's history, not a simulated second PR conversation.
A judge failure after capture can resume from the same archive with `--save-candidates` and
`--resume` without buying new reviewer passes. A malformed judge answer can retry once within
the original budget (`judgeRetries`); execution errors and exhausted quota do not trigger it.

## Blinded per-finding experiment

Use `--verify-findings` with `--live`, an explicit `--judge-model` and `--from-candidates`.
For example, after capturing the inputs above:

```bash
node backtest/cli.mjs "${args[@]}" --from-candidates "$pair/input" --verify-findings \
  --judge-model claude-opus-5-5 --checkpoint "$pair/claims.json"
```

For a trusted archive captured at an earlier revision of this engine, add `--candidate-revision`
with its full commit SHA in the local pi-action repository. The archive fingerprint is checked
against the capture revision's source bytes and the same replay inputs. Only the current code
runs. Use the same archive format and confirm the candidate digests and historical context match.

Each claim gets a fresh verifier process with no reviewer labels, votes or other reports in the
supplied context. Repeated keys on the same path and trigger are represented once; different keys
can still describe the same problem. Prior open triggers are checked independently, even if all
reviewers say they were fixed. This can use many more model calls than synthesis.

`assessments` records the evidence and five checks. A claim must be introduced, reachable,
demonstrable and actionable to qualify. Material claims block; lesser qualifying claims are
advisories. Everything else is discarded. Only blockers count toward the fixture grade. Finding
numbers are local to a snapshot. This experiment scores decisions on frozen history, not PR
publication, resolution or conversation behavior. It neither runs the apply step nor changes the
action's judge. A malformed decision can retry once within the original 25-turn, 20-minute
per-claim budget. Unresolved failures interrupt the round rather than implying approval.

### Consequence policy

Add `--consequence-policy` to the blinded command with a **new checkpoint** to replace the
model's materiality vote with a description of the direct consequence. The model gets the category
definitions, not their severity mapping. The other four checks still apply: a claim that isn't
introduced, reachable, demonstrable **and** actionable is discarded regardless of category.

| Consequence | Decision for qualifying claims |
| --- | --- |
| `data-loss`, `wrong-operation`, `silent-failure`, `workflow-failure` | Block |
| `degradation`, `recovery-guidance` | Advisory |
| `cosmetic` | Discard |

Use `none` for a claim without an established failure. An unknown category or `none` alongside
`demonstrable: true` fails validation. Each assessment records the category, checks, evidence and
computed disposition; compare claims and gates as well as snapshot verdicts. The verifier still
interprets the evidence, so deterministic mapping does not guarantee identical classifications.

For scoped discovery, triggered behavioral checks, clustered verification and optional isolated
base/head experiments, see the [functional investigation adapter](behavior/README.md). This is a
separate programmatic backtest, not an additional `cli.mjs` flag.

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

Add `--github-descriptions` to a fixture run to import the full description history with gh.
The importer checks creation and final edit times, completeness and the latest text against
GitHub. It rejects truncated or ambiguous histories instead of backdating today's body. Older
edits may contain removed text. Use only with trusted PRs. The import is in memory and its
content is part of the checkpoint fingerprint. Without that flag, fixtures use curated
`descriptions` (`at`, `body`). The report identifies the source and each revision time.

Only the latest eligible description and comments created and last edited by the round's `at`
are supplied. Supply `checks` with `head_sha`, `name`, `completed_at` and `conclusion`. Only
completed results on the exact SHA by the cutoff count. Without a cutoff this context is
omitted. The fixtures use original review submission times as approximations; checks that
finished during review may therefore be visible. Historical lockfiles are available in the export, not an installation.

`--scenario NAME` selects a fixture variant. Its rounds inherit a one-based `from` round and
override selected fields. The dismissal scenario adds a simulated human decision on the same
head after a later description edit. A `dismiss` record supplies comment metadata, `reason`
and a `target` concept. Exactly one prior open finding must match. Only then is its actual ID
used in a normal dismissal command. An absent, ambiguous or rejected decision is reported as
not exercised (nonzero exit), not as a successful dismissal. The picker scenario isolates
the async menu regression.

The separate `seeded` scenario starts with two synthetic findings on the same line in opposite
event orders. It tests the decision without depending on discovery. A scenario's `seed` supplies
an earlier `at` and `findings` for the first head. The planner builds a real checkpoint but counts
neither a model round nor a publication for it. Check `simulation.remaining` for the IDs still
open after the command, before the reviewer reassesses them.

Output is JSON. Each named `concepts` entry lists case-insensitive regexes that must all match
one finding's title, cause and impact combined (hyphens and underscores become spaces).
Use `{"claim":"pattern"}` to require a match in the title or cause, not an impact statement
that might contrast the bug with intended behavior. This also applies to dismissal matching.
In each round's `grade`, a missing `required` concept or a matched `forbidden` concept fails
that row and sets exit status 1. `allowed` concepts are optional. The report lists IDs by
concept and leaves all unmatched findings `unadjudicated` for inspection, not presumed correct
or incorrect. These are wording heuristics, not semantic recall measurements. Only scripted
runs check exact `expect` fields and use `scriptGrade` overrides (e.g. the #110 script replays
historical decisions while live grading requires the picker regression from round two).

Compare the actual findings using the same inputs and model settings. Live output includes
model label, reviewer turns (not judge turns), elapsed time, format repairs and reviewer
retries. `reviewerVerdicts` shows each slot's outcome. For graded rounds that reached synthesis,
`candidateGrades` scores the individual inputs separately without affecting pass/fail. On fusion failure, stderr
reports the head and available per-slot response shape, validation category and repair flag,
not the raw response. Neither preview nor scripted replay measures model quality.
