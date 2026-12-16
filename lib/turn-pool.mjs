import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only empty tickets are shared between runner processes, never prompts or review data.
export async function withTurnPool(count, run) {
  if (count < 2) return run();
  const dir = mkdtempSync(join(tmpdir(), "fusion-turns-"));
  try {
    for (let i = 0; i < count; i++) mkdirSync(join(dir, "active-" + i));
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function releaseTurns(dir, count, slot) {
  for (let i = 0; i < count; i++) mkdtempSync(join(dir, "spare-"));
  rmdirSync(join(dir, "active-" + slot));
}

// Runs only in the isolated child runner. The parent stays free to release tickets.
export function waitForTurn(dir, until) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < until) {
    const siblings = readdirSync(dir).filter(name => name.startsWith("active-")).length > 1;
    if (borrowTurn(dir)) return true;
    if (!siblings) break;
    Atomics.wait(signal, 0, 0, Math.min(100, until - Date.now()));
  }
  return false;
}

export function borrowTurn(dir) {
  for (const ticket of readdirSync(dir)) {
    if (!/^spare-[A-Za-z0-9]{6}$/.test(ticket)) continue;
    try {
      // Atomic even when two verifiers ask for the last turn simultaneously.
      mkdirSync(join(dir, ticket, "claimed"));
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  return false;
}
