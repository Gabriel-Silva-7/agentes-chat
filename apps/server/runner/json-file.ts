import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** The file's JSON, or null when it is missing or not JSON. */
export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * A file's text when it is a plain file of at most `maxBytes`, else null. Never waits on a pipe put in its place, reads
 * no more than the size it had when opened, and follows a link only when `follow`: root reads folders an agent's user
 * had, where a blocked open would hang it, a file that keeps growing would fill its memory, and a link could point
 * anywhere. With `owner`, only a file of that user's.
 */
export function readSmallText(file: string, maxBytes: number, follow = false, owner?: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (follow ? 0 : (constants.O_NOFOLLOW ?? 0)) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes || (owner !== undefined && st.uid !== owner)) return null;
    const bytes = Buffer.alloc(st.size);
    return bytes.toString("utf8", 0, readSync(fd, bytes, 0, st.size, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A small file's JSON, read as `readSmallText` does; null when it isn't JSON. */
export function readSmallJson(file: string, maxBytes: number, follow = false, owner?: number): unknown {
  const text = readSmallText(file, maxBytes, follow, owner);
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** A file or folder itself on disk, not only in memory: a power cut from here on leaves it as it is now. */
export function syncPath(p: string) {
  const fd = openSync(p, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A folder on disk with all it holds (`syncPath`). Only for one whose files are all plain. */
export function syncTree(dir: string) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) syncTree(p);
    else syncPath(p);
  }
  syncPath(dir);
}

/** Written whole (mode 600), then renamed: a crash never leaves half a file. */
export function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}
