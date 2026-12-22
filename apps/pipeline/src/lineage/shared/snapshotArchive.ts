/**
 * #849 (design 56 §4.1 stage 2, acceptance (1)): one offline snapshot
 * (`PAPERPILOT_OFFLINE_CAPTURE` directory, see `offlineReplay.ts`) as ONE
 * file — a deterministic gzip'd ustar archive — so it can be hashed, stored
 * in R2 under `snapshots/<theme>/<id>/` and restored in the pipeline
 * Container (`containerRunCli.ts`) and on a runner bit for bit.
 *
 * Written here (no `tar` binary) so packing and unpacking behave the same on
 * the runner, on a Mac and in the Container image, and so unpacking can be
 * strict:
 *  - pack: regular files only (a symlink, device or socket is refused), in
 *    byte order of their relative path, mode 0644, uid/gid 0, mtime 0, no
 *    user names; directories are implied by the file paths. The same tree
 *    always gives the same bytes on one platform (gzip's OS byte differs by
 *    platform, which is why the archive's own sha256 is what both sides
 *    check, never a re-pack).
 *  - unpack: only regular files and directories; every path relative,
 *    `[A-Za-z0-9._-]` segments, no `.`/`..` segment, no absolute path; each
 *    header's checksum verified; size caps per file, per archive and on the
 *    decompressed stream; files created exclusively (`wx`), never over an
 *    existing path; the destination must not exist or be empty.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
/** Caps of an unpack (a captured theme is a few MB). */
export const SNAPSHOT_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
export const SNAPSHOT_UNPACKED_MAX_BYTES = 512 * 1024 * 1024;
export const SNAPSHOT_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const SNAPSHOT_MAX_ENTRIES = 200_000;

export class SnapshotArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotArchiveError";
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const SEGMENT_RE = /^[A-Za-z0-9._-]{1,255}$/;

/** A safe relative POSIX path (see the module header), or throws. */
export function checkEntryPath(path: string): string {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0"))
    throw new SnapshotArchiveError(`unsafe archive path ${JSON.stringify(path.slice(0, 120))}`);
  const segments = path.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || !SEGMENT_RE.test(seg))
      throw new SnapshotArchiveError(`unsafe archive path ${JSON.stringify(path.slice(0, 120))}`);
  }
  return path;
}

/** Every regular file under `root`, relative, in byte order. */
export function listSnapshotFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = rel === "" ? root : join(root, rel);
    for (const name of readdirSync(abs)) {
      const childRel = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(join(root, childRel));
      if (st.isDirectory()) walk(childRel);
      else if (st.isFile()) out.push(checkEntryPath(childRel));
      else throw new SnapshotArchiveError(`not a regular file: ${childRel}`);
    }
  };
  walk("");
  return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function writeString(buf: Buffer, offset: number, len: number, value: string): void {
  const b = Buffer.from(value, "utf-8");
  if (b.length > len)
    throw new SnapshotArchiveError(`header field too long: ${value.slice(0, 60)}`);
  b.copy(buf, offset);
}

function writeOctal(buf: Buffer, offset: number, len: number, value: number): void {
  // len-1 octal digits + NUL.
  const text = value.toString(8).padStart(len - 1, "0");
  if (text.length > len - 1) throw new SnapshotArchiveError(`value too large for header: ${value}`);
  writeString(buf, offset, len, `${text}\0`);
}

/** ustar name/prefix split (name ≤ 100, prefix ≤ 155, split at a `/`). */
function splitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new SnapshotArchiveError(`path too long for ustar: ${path.slice(0, 120)}`);
}

function header(path: string, size: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  const { name, prefix } = splitName(path);
  writeString(h, 0, 100, name);
  writeOctal(h, 100, 8, 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, 0);
  h.fill(0x20, 148, 156); // checksum field counts as spaces
  h[156] = 0x30; // '0' regular file
  writeString(h, 257, 6, "ustar\0");
  writeString(h, 263, 2, "00");
  writeString(h, 345, 155, prefix);
  let sum = 0;
  for (const byte of h) sum += byte;
  writeString(h, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

/** The uncompressed ustar bytes of `root` (deterministic). */
export function tarDirectory(root: string): Buffer {
  const parts: Buffer[] = [];
  for (const rel of listSnapshotFiles(root)) {
    const bytes = readFileSync(join(root, rel));
    if (bytes.length > SNAPSHOT_MAX_FILE_BYTES)
      throw new SnapshotArchiveError(`file too large for a snapshot: ${rel}`);
    parts.push(header(rel, bytes.length), bytes);
    const pad = (BLOCK - (bytes.length % BLOCK)) % BLOCK;
    if (pad > 0) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

/** `root` as a gzip'd ustar archive + its sha256. */
export function packSnapshot(root: string): { bytes: Buffer; sha256: string; files: number } {
  const tar = tarDirectory(root);
  const bytes = gzipSync(tar, { level: 9 });
  return { bytes, sha256: sha256Hex(bytes), files: listSnapshotFiles(root).length };
}

function readString(buf: Buffer, offset: number, len: number): string {
  const end = buf.indexOf(0, offset);
  const stop = end === -1 || end > offset + len ? offset + len : end;
  return buf.subarray(offset, stop).toString("utf-8");
}

function readOctal(buf: Buffer, offset: number, len: number): number {
  const text = readString(buf, offset, len).trim();
  if (!/^[0-7]{1,12}$/.test(text)) throw new SnapshotArchiveError("bad numeric header field");
  return Number.parseInt(text, 8);
}

export interface UnpackOptions {
  /** The expected sha256 of the archive bytes (checked BEFORE anything is
   * decompressed or written). */
  sha256: string;
  maxArchiveBytes?: number;
  maxUnpackedBytes?: number;
}

/**
 * Verifies and unpacks `archive` into `dest` (which must not exist or be
 * empty). Returns the files written. Throws SnapshotArchiveError on any
 * check failure; nothing is written before the sha256 matched.
 */
export function unpackSnapshot(
  archive: Uint8Array,
  dest: string,
  opts: UnpackOptions,
): { files: number; bytes: number } {
  const maxArchive = opts.maxArchiveBytes ?? SNAPSHOT_ARCHIVE_MAX_BYTES;
  const maxUnpacked = opts.maxUnpackedBytes ?? SNAPSHOT_UNPACKED_MAX_BYTES;
  if (!/^[0-9a-f]{64}$/.test(opts.sha256))
    throw new SnapshotArchiveError("expected sha256 is not 64 lowercase hex digits");
  if (archive.byteLength > maxArchive) throw new SnapshotArchiveError("archive too large");
  const got = sha256Hex(archive);
  if (got !== opts.sha256)
    throw new SnapshotArchiveError(`archive sha256 ${got} does not match ${opts.sha256}`);
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: maxUnpacked + BLOCK * 4 });
  } catch (e) {
    throw new SnapshotArchiveError(`archive does not decompress: ${(e as Error).message}`);
  }
  if (existsSync(dest) && readdirSync(dest).length > 0)
    throw new SnapshotArchiveError(`destination ${dest} is not empty`);
  mkdirSync(dest, { recursive: true });
  const seen = new Set<string>();
  let offset = 0;
  let files = 0;
  let total = 0;
  let entries = 0;
  let ended = false;
  while (offset + BLOCK <= tar.length) {
    const h = tar.subarray(offset, offset + BLOCK);
    if (h.every((b) => b === 0)) {
      ended = true;
      break;
    }
    entries += 1;
    if (entries > SNAPSHOT_MAX_ENTRIES) throw new SnapshotArchiveError("too many entries");
    const stored = readOctal(h, 148, 8);
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (h[i] as number);
    if (sum !== stored) throw new SnapshotArchiveError("header checksum mismatch");
    if (readString(h, 257, 6) !== "ustar") throw new SnapshotArchiveError("not a ustar archive");
    const name = readString(h, 0, 100);
    const prefix = readString(h, 345, 155);
    const type = h[156] === 0 ? "0" : String.fromCharCode(h[156] as number);
    const size = readOctal(h, 124, 12);
    offset += BLOCK;
    let path = prefix === "" ? name : `${prefix}/${name}`;
    if (type === "5") {
      if (size !== 0) throw new SnapshotArchiveError("directory entry with data");
      path = path.replace(/\/$/, "");
      mkdirSync(join(dest, checkEntryPath(path)), { recursive: true });
      continue;
    }
    if (type !== "0")
      throw new SnapshotArchiveError(`entry type ${JSON.stringify(type)} is not allowed`);
    checkEntryPath(path);
    if (seen.has(path)) throw new SnapshotArchiveError(`duplicate entry ${path}`);
    seen.add(path);
    if (size > SNAPSHOT_MAX_FILE_BYTES) throw new SnapshotArchiveError(`file too large: ${path}`);
    total += size;
    if (total > maxUnpacked) throw new SnapshotArchiveError("unpacked size over the cap");
    if (offset + size > tar.length) throw new SnapshotArchiveError(`truncated entry ${path}`);
    const target = join(dest, path);
    const dir = path.includes("/") ? join(dest, path.slice(0, path.lastIndexOf("/"))) : dest;
    mkdirSync(dir, { recursive: true });
    writeFileSync(target, tar.subarray(offset, offset + size), { flag: "wx", mode: 0o644 });
    files += 1;
    offset += size + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  if (!ended) throw new SnapshotArchiveError("archive has no end marker");
  return { files, bytes: total };
}
