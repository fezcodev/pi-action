import { createHash } from 'node:crypto';
import { scopes, references, discoveryPrompt } from './plan.mjs';
import { discover } from './discovery.mjs';
import { evaluate } from './evaluate.mjs';

// Run on the same historical input as Fusion. Callers supply isolation, budgets and checkpoints.
export async function experiment({ snapshot, context, scoped, image, ask }) {
  const { input, paths } = snapshot;
  const groups = scopes(paths, input['diff.patch']);
  const reports = [];
  const candidates = new Map();
  for (const [i, files] of groups.entries()) {
    const prompt = discoveryPrompt({ context, metadata: input['pr.json'], guidance: input['review-guidance.md'],
      files, scoped, references: scoped ? [] : references(snapshot, files) });
    const jobs = [0, 1].map(async slot => {
      const tag = `discover-${i}-${slot}`;
      const report = await ask(tag, prompt, answer => {
        const result = discover(answer, paths);
        if (scoped && result.claims.length > 3) throw Error('Too many scoped candidates');
        return result;
      }, slot);
      return { tag, assigned: files.map(f => f.path), ...report };
    });
    const outcomes = await Promise.allSettled(jobs);
    const failed = outcomes.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    for (const { value } of outcomes) {
      reports.push(value);
      for (const claim of value.claims) {
        const key = createHash('sha256').update(JSON.stringify(claim)).digest('hex');
        if (!candidates.has(key)) candidates.set(key, { claim, sources: [] });
        candidates.get(key).sources.push(value.tag);
      }
    }
  }
  const ordered = [...candidates.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);
  const rows = await evaluate({ context, claims: ordered.map(c => c.claim), snapshot, image, ask });
  return { reports, candidates: ordered, rows };
}
