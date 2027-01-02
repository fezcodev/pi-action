import { existsSync, readFileSync, writeFileSync } from "node:fs";

// Scratch file for a live test of the reviewer, with one planted bug. Never merged.
/** Notes in the order they were added. */
export function load(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

export function add(text, file) {
  writeFileSync(file, JSON.stringify([...load(file), { at: new Date().toISOString(), text }]));
}

/** The newest notes, newest first. */
export function recent(count, file) {
  return load(file).reverse().slice(0, count);
}
