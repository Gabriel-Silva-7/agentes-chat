const MIB = 1024 * 1024;

/** The most a file may be in one request, or whole in memory. A bigger one goes up in parts (ADR 0328). */
export const DRIVE_FILE_BYTES = 256 * MIB;
/** One part of an upload, and the largest file sent in one request by an app that knows parts. */
export const UPLOAD_PART_BYTES = 8 * MIB;
/** The most parts a bucket takes in one upload (S3 and R2). */
const UPLOAD_MAX_PARTS = 10_000;
/** The part size of a file of `size` bytes: `UPLOAD_PART_BYTES` up to 78 GB, then whole MiB so its parts fit. */
export const uploadPartBytes = (size: number) =>
  Math.max(UPLOAD_PART_BYTES, Math.ceil(size / UPLOAD_MAX_PARTS / MIB) * MIB);

/** The most files and folders, together, one zip is asked for by id: they go in its address, which servers limit. */
export const DRIVE_ZIP_IDS = 200;

/** The bundle in a workspace's exported zip, beside its `wiki/` and `drive/`: what an import of that zip reads. */
export const EXPORT_BUNDLE_FILE = "agentes-chat.json";

/** Public Drive links last one day from creation or renewal unless a different duration was requested. */
export const DRIVE_LINK_DEFAULT_MINUTES = 24 * 60;
/** Only this explicit choice removes the time limit. Missing, zero or invalid minutes never do. */
export type DriveLinkMinutes = number | "never";
