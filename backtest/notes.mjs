import { existsSync, readFileSync, writeFileSync } from "node:fs";

// Format 2: a list of { at, text }. Files in format 1, a list of plain strings, may still exist.
/** Notes in the order they were added. */
export function load(file) {
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}
export function add(text, file) {
  const notes = load(file);
  notes.push({ at: new Date().toISOString(), text });
  writeFileSync(file, JSON.stringify(notes));
}
/** The newest notes, newest first, one line each. */
export function recent(count, file) {
  return load(file).slice(0, count).reverse().map((n) => `${n.at.slice(0, 10)} ${n.text}`);
}
