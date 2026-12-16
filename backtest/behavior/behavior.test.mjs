import test from 'node:test';
import assert from 'node:assert/strict';
import { changes, discover, investigation } from './discovery.mjs';
import { discoveryPrompt, scopes } from './plan.mjs';
import { decision, partition, reconcile } from './triage.mjs';
import { evaluate } from './evaluate.mjs';
import { packet } from './probe.mjs';
import { experiment } from './experiment.mjs';

const claim = { path: 'x.ts', line: 2, title: 'bad return', trigger: 'empty', expected: 'ok', actual: 'throws', uncertainty: 'none' };
const positive = { introduced: true, reachable: true, actionable: true, demonstrable: true, uncertain: false,
  evidence: 'x.ts:2 rejects instead of returning a result', consequence: 'silent-failure' };
const probe = { files: ['x.ts'], program: 'process.exit(42)' };

test('diff triggers cover removals and ignore context, prose and tests', () => {
  const patch = 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n cancel()\n-finally { cleanup() }\n+throw new Error()';
  const files = changes(['x.ts', 'x.test.ts', 'README.md'].map(path => ({ path, patch })));
  assert.deepEqual(files.map(f => f.checks), [['failure', 'lifetime'], [], []]);
  assert.match(investigation(files, ['caller.ts:2']), /caller.ts:2/);
  assert.doesNotMatch(investigation(files, []), /loading flags/);
});

test('balanced scopes retain every file and keep oversized patches on disk', () => {
  const paths = ['a','b','c','d'];
  const files = scopes(paths, paths.map(p => `diff --git a/${p} b/${p}\n+${'x'.repeat(120000)}\n`).join(''));
  assert.equal(files.length, 2);
  assert.deepEqual(files.flat().map(f => f.path).sort(), paths);
  assert.match(discoveryPrompt({ files: files[0], references: [], context: 'ctx' }), /Read the assigned hunks/);
  assert.throws(() => scopes(paths, 'incomplete'));
});

test('uncapped discovery preserves the fourth report, checks anchors and strips extra fields', () => {
  const answer = c => JSON.stringify({ coverage: [{path:'x.ts',behavior:'checks caller'}], claims: Array(4).fill(c) });
  const result = discover(answer({...claim, reviewer: 'Claude'}), ['x.ts']);
  assert.equal(result.claims.length, 4);
  assert.deepEqual(result.claims[3], claim);
  assert.throws(() => discover(answer(claim), ['y.ts']));
});

test('partition never silently drops or doubles a claim; conflicts do not get a majority vote', () => {
  for (const groups of [[[0],[0]], [[0]], [[1],[2]], [[],[0,1]], [['0'],[1]]]) {
    assert.throws(() => partition(JSON.stringify({groups}), 2));
  }
  assert.deepEqual(partition('{"groups":[[1,0]]}', 2), [[0,1]]);
  assert.equal(reconcile(['block','block','advisory'].map(disposition => ({disposition}))), 'conflict');
});

test('lack of external evidence is not a rebuttal; inconsistent facts rejected', () => {
  const check = fields => decision(JSON.stringify({...positive,...fields}),1).disposition;
  assert.equal(check({}), 'block');
  assert.equal(check({demonstrable:false,consequence:'none',uncertain:true}), 'unresolved');
  assert.equal(check({demonstrable:false,consequence:'none'}), 'discard');
  assert.throws(() => check({uncertain:true}));
  assert.throws(() => decision('{"split":true}', 1));
});

test('bad cluster splits before verification; a real experiment is never a verdict', async () => {
  const calls = [];
  const answers = [{groups:[[0,1]]},{split:true},{...positive,probe},{...positive, introduced:false},positive];
  const rows = await evaluate({ claims: [claim,claim], context:'ctx', image:'test',
    ask: (tag, prompt, decode) => { calls.push(tag); return decode(JSON.stringify(answers.shift())); },
    run: () => ({status:'ran',base:'violated',head:'violated'}) });
  assert.deepEqual(calls,['group','verify-0-1','verify-0','recheck-0','verify-1']);
  assert.deepEqual(rows.map(r => [r.initial.disposition,r.final.disposition]), [['block','discard'],['block','block']]);
});

test('no probe when disabled or no claims; inconclusive evidence cannot promote a claim', async () => {
  assert.deepEqual(await evaluate({claims:[]}), []);
  for (const image of [undefined, 'test']) {
    let calls = 0;
    const [row] = await evaluate({claims:[claim], context:'ctx', image,
      ask: () => { calls++; return {probe,disposition:'unresolved'}; },
      run: () => { assert.ok(image); return {status:'ran',head:'inconclusive'}; }});
    assert.equal(calls,1); assert.equal(row.final.disposition,'unresolved');
  }
});

test('one shared finding survives two slots with no votes or reviewer labels exposed', async () => {
  const snapshot = { paths: ['x.ts'], input: { 'diff.patch': 'diff --git a/x.ts b/x.ts\n+throw 1' } };
  const result = await experiment({ snapshot, context: 'ctx', scoped: true, ask: (tag, prompt, decode, slot) => {
    if (slot !== undefined) return decode(JSON.stringify({coverage:[{path:'x.ts', behavior:'called'}], claims:[claim]}));
    assert.equal(tag, 'verify-0');
    assert.doesNotMatch(prompt, /discover-0-/);
    return decode(JSON.stringify(positive));
  }});
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].sources.length, 2);
  assert.equal(result.rows[0].initial.disposition, 'block');
  await assert.rejects(experiment({ snapshot, context: 'ctx', scoped: true, ask: () => { throw Error('missing slot'); } }));
});

test('invalid paths and oversized programs fail before execution', () => {
  for (const path of ['../other', '/etc/foo', '.git/config', 'a/.env', 'a/./x', 'dir\\foo']) {
    assert.throws(() => packet('.', 'a'.repeat(40), {...probe,files:[path]}), /Invalid filename/);
  }
  assert.throws(() => packet('.', 'a'.repeat(40), {...probe,program:'x'.repeat(5001)}), /Invalid experiment/);
});
