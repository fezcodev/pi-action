import { groupingPrompt, partition, verificationPrompt, decision } from './triage.mjs';
import { differential } from './probe.mjs';

// `ask` supplies a fresh, read-only, label-blind model session for each request.
export async function evaluate({ claims, context, ask, snapshot, image, run = differential }) {
  const groups = claims.length < 2 ? claims.map((_, i) => [i]) :
    await ask('group', groupingPrompt(claims), answer => partition(answer, claims.length));
  const rows = [];
  async function verify(ids) {
    const variants = ids.map(i => claims[i]);
    const check = experiment => ask(`${experiment ? 'recheck' : 'verify'}-${ids.join('-')}`,
      verificationPrompt(context, variants, experiment), answer => decision(answer, ids.length));
    const initial = await check();
    if (initial.split) {
      for (const id of ids) await verify([id]);
      return;
    }
    const row = { ids, initial, final: initial };
    if (image && initial.probe) {
      row.observation = run(snapshot, initial.probe, image);
      if (row.observation.status === 'ran' && row.observation.head !== 'inconclusive') {
        const revised = await check({ probe: initial.probe, observation: row.observation });
        // Keep the static arm intact even if new evidence reveals a bad grouping.
        row.final = revised.split ? { disposition: 'unresolved', evidence: 'Experiment requires separate assessments' } : revised;
      }
    }
    rows.push(row);
  }
  for (const group of groups) await verify(group);
  return rows;
}
