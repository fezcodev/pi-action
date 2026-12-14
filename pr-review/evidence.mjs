// Keep only metadata. Job output, annotations and logs are not review context.
export function completedChecks(checks, head, cutoff) {
  const end = Date.parse(cutoff);
  return checks
    .filter(
      (c) =>
        c?.head_sha === head &&
        typeof c.name === "string" &&
        c.conclusion &&
        Date.parse(c.completed_at) <= end &&
        !/^pi-review$/i.test(c.name)
    )
    .map(({ name, conclusion, completed_at }) => ({ name: name.slice(0, 200), conclusion, completed_at }));
}

// Avoid using an edit to a past comment or description before that edit actually existed.
export function historicalContext(fixture, round, head) {
  const at = Date.parse(round.at);
  const snapshots = fixture?.descriptions ?? [];
  const intent = snapshots
    .filter((item) => Date.parse(item.at) <= at)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  const comments = (round.comments ?? []).filter(
    (c) => Date.parse(c.created_at) <= at && Date.parse(c.updated_at ?? c.created_at) <= at
  );
  const checks = completedChecks(round.checks ?? [], head, round.at);
  return { comments, checks, ...(intent ? { body: intent.body, description_at: intent.at } : {}) };
}
