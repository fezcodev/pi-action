# Functional investigation experiment

These are opt-in backtest components, not a review action or a publisher. The caller supplies a trusted historical snapshot and an isolated model adapter. Keep case selection, labels, later fixes, checkouts with history, model output and grading outside model-visible directories. Use historical intent and guidance as described in [historical replay](../README.md).

```js
import { experiment } from './experiment.mjs';
const { reports, candidates, rows } = await experiment({
  snapshot: { checkout, base, head, paths, input },
  context, scoped: false, ask,
  // Optional: image: 'sha256:<64 lowercase hex digits of a local Node 22 image>'
});
```

- `checkout` is the host repository. `head` and `base` are full commit IDs. `paths` is the ordered list of changed paths from the same `git diff --no-renames` used for `input['diff.patch']`. Supply `input['pr.json']` and optional `input['review-guidance.md']`. Write these, `scope.json` (full scope, no dismissals) and patch to `context` in the read-only review environment. Use only trusted repositories and an exported head tree without Git history.
- `ask(tag, prompt, decode, slot)` starts a fresh read-only session and returns `decode(answer)` or throws. Discovery uses slots 0 and 1 in parallel. All other calls omit slot; use a fixed independent verifier. Keep group-only calls tool-free. Enforce time and turn limits outside the model. Checkpoint by snapshot, model, prompt and code version, not tag alone. A failed or incomplete call is not an approval.
- `scoped: true` uses the three-candidate scoped control. `false` uses the same partitions, adds diff-triggered objectives and symbol references, and removes the count cap. File groups and references are heuristics, not semantic call graphs. Raw candidates and source tags are retained separately from adjudication. `rows[].ids` indexes `candidates`. Use `initial` for static outcomes and `final` for the paired experimental outcomes from the same discoveries. Unresolved is neither a rebuttal nor a publishable finding.
- To replay saved hypotheses, pass `claims` (without source identities), `context`, `ask`, `snapshot` and optionally `image` directly to `evaluate` in `evaluate.mjs`. Grouping never sees prior dispositions. A verifier can split an over-merged group; `reconcile` flags conflicts when comparing old decisions.

## Execution boundary

Omit `image` to disable execution. This requires local Linux Docker, a trusted preloaded Node 22 image ID and trusted snapshots containing no secrets. Prefer a dedicated disposable worker; containers share the host kernel. The Docker daemon is privileged infrastructure; never give its socket to a model, a checkout or a test. Only the trusted coordinator invokes Docker. Do not enable this on a production runner or for arbitrary forks.

Each proposed check runs on both commits in separate unprivileged, network-disabled containers with resource limits, no host mounts, no inherited credentials and a small writable tmpfs. Input is the proposed program and selected regular Git text blobs. No project installs or test command is needed. The adapter sees only exit-based observations, never container output. A model-written program can be wrong or return an arbitrary exit code. Review the program and contract; do not treat an exit code, missing base implementation, or a simulation as proof of a regression. Reassessment cannot publish anything. Native UI and platform-dependent behavior may still require a device.
