import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// No checkout mount. Only plain text blobs from this revision enter the container.
export function packet(checkout, revision, probe) {
  if (!/^[a-f0-9]{40}$/.test(revision) || typeof probe?.program !== 'string' || !probe.program.trim() ||
      probe.program.length > 5000 || !Array.isArray(probe.files) || !probe.files.length || probe.files.length > 12) {
    throw Error('Invalid experiment');
  }
  const files = [];
  let total = 0;
  const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: checkout, maxBuffer: 1024 * 1024, stdio: 'pipe', encoding: 'utf8',
  });
  for (const path of new Set(probe.files)) {
    if (typeof path !== 'string' || path.length > 512 || path.split('/').some(p =>
      !/^[\w@()+. -]+$/.test(p) || /^(?:\.{1,2}|\.git|\.env(?:\..*)?)$/i.test(p))) throw Error('Invalid filename');
    const record = git('ls-tree', '-z', revision, '--', path);
    if (!record) continue;
    if (!/^100(?:644|755) blob /.test(record)) throw Error('Not a regular blob');
    const data = git('cat-file', 'blob', `${revision}:${path}`);
    total += Buffer.byteLength(data);
    if (total > 1024 * 1024 || /[\0\uFFFD]/.test(data)) throw Error('Unsupported blob');
    files.push([path, data]);
  }
  return JSON.stringify({ files, program: probe.program });
}

const bootstrap = `
const fs = require('node:fs');
const {files, program} = JSON.parse(fs.readFileSync(0, 'utf8'));
for (const [file, data] of files) {
  fs.mkdirSync(require('node:path').dirname(file), {recursive:true});
  fs.writeFileSync(file, data, {flag:'wx'});
}
fs.writeFileSync('.experiment.cjs', program, {flag:'wx'});
require('./.experiment.cjs');`;

function observe(image, input) {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw Error('Expected local Node image ID');
  const name = `fusion-probe-${randomUUID()}`;
  const config = mkdtempSync(join(tmpdir(), 'empty-docker-'));
  const env = { PATH: process.env.PATH, DOCKER_CONFIG: config, HOME: config };
  try {
    const { status, error } = spawnSync('docker', ['run', '--rm', '--name', name, '--pull=never', '-i',
      '--network=none', '--read-only', '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=32', '--memory=192m', '--memory-swap=192m', '--cpus=0.5', '--ulimit=cpu=4:5', '--log-driver=none',
      '--tmpfs=/work:rw,noexec,nosuid,nodev,size=16m,mode=1777', '--workdir=/work', '--entrypoint=node',
      image, '--experimental-strip-types', '-e', bootstrap], {
      env, input, timeout: 12000, killSignal: 'SIGKILL', stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (error || status === null || status === 125) {
      spawnSync('docker', ['rm', '-f', name], { env, timeout: 5000, stdio: 'ignore' });
      throw Error('Container failed or timed out');
    }
    return status === 0 ? 'satisfied' : status === 42 ? 'violated' : 'inconclusive';
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
}

export function differential({ checkout, base, head }, probe, image) {
  const result = {};
  for (const [side, revision] of Object.entries({ base, head })) {
    let input;
    try { input = packet(checkout, revision, probe); }
    catch { return { status: 'unsupported' }; }
    result[side] = observe(image, input);
  }
  return { status: 'ran', ...result };
}
