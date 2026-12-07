import { readdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Turns of this process on a copy, by its file. */
const holding = new Map<string, number>();

/**
 * In an agent's worker: a copy of a sign-in root keeps, just placed in `file` for a turn. It goes once the agent's last
 * turn on it ends (the returned call), so the agent's user keeps no sign-in between turns. A worker killed mid-turn
 * leaves its copy until that agent's next worker starts (`dropCopies`), even if the account is removed meanwhile.
 */
export function holdCopy(file: string): () => void {
  holding.set(file, (holding.get(file) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (holding.get(file) ?? 1) - 1;
    if (left > 0) return void holding.set(file, left);
    holding.delete(file);
    try {
      rmSync(file, { force: true });
    } catch {
      // the turn's own shell may have put anything there, and the turn it ends already ended
    }
  };
}

/**
 * A worker starting, before any turn of its own: the copies `holdCopy` left in the agent's folders for accounts of one
 * kind (`dir`, one folder per account; `rel`, the sign-in's file in it) when its last worker was killed mid-turn go.
 * One worker per agent runs at a time, so none of them is in use.
 */
export function dropCopies(dir: string, rel: string) {
  let ids: string[] = [];
  try {
    ids = readdirSync(dir);
  } catch {
    // no account of that kind here yet
  }
  for (const id of ids) {
    try {
      rmSync(path.join(dir, id, rel), { force: true });
    } catch {
      // not an account's folder: its own shell may have put anything there
    }
  }
}
