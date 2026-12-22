import { execFileSync } from 'node:child_process';

export function references({ checkout, head }, files) {
  if (!/^[a-f0-9]{40}$/.test(head)) throw Error('Expected full commit SHA');
  const symbols = [...new Set(files.flatMap(f => f.symbols))].filter(s => /^\w{4,64}$/.test(s)).slice(0, 45);
  if (!symbols.length) return [];
  let raw;
  try {
    raw = execFileSync('git', ['grep', '-In', '-w', '-E', '-m', '3', '-e', symbols.join('|'), head, '--',
      '*.md', '*.swift', '*.ts', '*.js', '*.tsx', '*.py', '*.rs', '*.go', '*.mjs', '*.sh'],
    { cwd: checkout, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: 'pipe' });
  } catch (error) {
    if (error.status === 1) return [];
    throw error;
  }
  const selected = [];
  const lines = raw.trim().split('\n').map(s => s.slice(head.length + 1, head.length + 321));
  const own = new Set(files.map(f => f.path));
  for (const pattern of [/readme|\.md:/i, /test|spec/i, /./]) {
    const hits = lines.filter(l => pattern.test(l) && !selected.includes(l) &&
      (!own.has(l.split(':')[0]) || /test|spec|\.md:/i.test(l)));
    selected.push(...hits.slice(0, 14));
  }
  return selected;
}
