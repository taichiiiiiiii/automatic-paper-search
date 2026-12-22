/**
 * #849: the offline snapshot archive (one deterministic tar.gz per capture)
 * and its strict unpacking.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { SNAPSHOT_SCHEMA } from "../../../src/lineage/shared/offlineReplay.js";
import {
  checkEntryPath,
  listSnapshotFiles,
  packSnapshot,
  SnapshotArchiveError,
  sha256Hex,
  tarDirectory,
  unpackSnapshot,
} from "../../../src/lineage/shared/snapshotArchive.js";
import { main as archiveCli } from "../../../src/lineage/shared/snapshotArchiveCli.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "pp-snap-849-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A snapshot-shaped tree (manifest, index, bodies, cache). */
function snapshotTree(complete = true): string {
  const root = join(tmp(), "snap");
  mkdirSync(join(root, "http", "bodies"), { recursive: true });
  mkdirSync(join(root, "cache"), { recursive: true });
  writeFileSync(
    join(root, "manifest.json"),
    `${JSON.stringify({ schema: SNAPSHOT_SCHEMA, clock: "2026-12-24T00:00:00.000Z", credentials: {}, complete })}\n`,
  );
  writeFileSync(join(root, "http", "index.jsonl"), '{"key":"k","seq":0}\n');
  const body = gzipSync(Buffer.from("x".repeat(1000)));
  writeFileSync(join(root, "http", "bodies", `${"b".repeat(64)}.gz`), body);
  writeFileSync(join(root, "cache", "github_stars.json"), "{}\n");
  return root;
}

/** A raw ustar header for crafting hostile archives. */
function rawHeader(name: string, size: number, type = "0"): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, "utf-8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.fill(0x20, 148, 156);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}
function rawArchive(entries: Array<{ name: string; data?: string; type?: string }>): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    parts.push(rawHeader(e.name, data.length, e.type ?? "0"), data);
    parts.push(Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

describe("#849 snapshot archive: pack", () => {
  it("round-trips a snapshot tree byte for byte", () => {
    const root = snapshotTree();
    const packed = packSnapshot(root);
    expect(packed.sha256).toBe(sha256Hex(packed.bytes));
    expect(packed.files).toBe(4);
    const dest = join(tmp(), "out");
    const r = unpackSnapshot(packed.bytes, dest, { sha256: packed.sha256 });
    expect(r.files).toBe(4);
    for (const rel of listSnapshotFiles(root))
      expect(readFileSync(join(dest, rel)).equals(readFileSync(join(root, rel)))).toBe(true);
  });

  it("is deterministic (same tree → same bytes; file times do not matter)", () => {
    const a = snapshotTree();
    const b = snapshotTree();
    expect(tarDirectory(a).equals(tarDirectory(b))).toBe(true);
    expect(packSnapshot(a).sha256).toBe(packSnapshot(b).sha256);
  });

  it("orders entries by path and splits long paths into the ustar prefix", () => {
    const root = join(tmp(), "deep");
    const long = `${"d".repeat(60)}/${"e".repeat(60)}`;
    mkdirSync(join(root, long), { recursive: true });
    writeFileSync(join(root, long, `${"f".repeat(64)}.json`), "1");
    writeFileSync(join(root, "a.json"), "2");
    expect(listSnapshotFiles(root)).toEqual(["a.json", `${long}/${"f".repeat(64)}.json`]);
    const packed = packSnapshot(root);
    const dest = join(tmp(), "deep-out");
    unpackSnapshot(packed.bytes, dest, { sha256: packed.sha256 });
    expect(readFileSync(join(dest, long, `${"f".repeat(64)}.json`), "utf-8")).toBe("1");
  });

  it("refuses a symlink in the tree", () => {
    const root = snapshotTree();
    symlinkSync("/etc/passwd", join(root, "cache", "link.json"));
    expect(() => packSnapshot(root)).toThrow(SnapshotArchiveError);
  });
});

describe("#849 snapshot archive: unpack is strict", () => {
  it("checks the sha256 before writing anything", () => {
    const packed = packSnapshot(snapshotTree());
    const dest = join(tmp(), "never");
    expect(() => unpackSnapshot(packed.bytes, dest, { sha256: "0".repeat(64) })).toThrow(
      /does not match/,
    );
    expect(existsSync(dest)).toBe(false);
    expect(() => unpackSnapshot(packed.bytes, dest, { sha256: "ABC" })).toThrow(/64 lowercase/);
  });

  it.each([
    ["../escape.json", "0"],
    ["a/../../escape.json", "0"],
    ["/abs.json", "0"],
    ["a/./b.json", "0"],
    ["a\\b.json", "0"],
    ["link", "2"],
    ["hard", "1"],
    ["pax", "x"],
    ["dev", "3"],
  ])("refuses %j (type %s)", (name, type) => {
    const bytes = rawArchive([{ name, data: type === "0" ? "pwned" : "", type }]);
    const dest = join(tmp(), "dest");
    expect(() => unpackSnapshot(bytes, dest, { sha256: sha256Hex(bytes) })).toThrow(
      SnapshotArchiveError,
    );
    expect(existsSync(join(dest, "..", "escape.json"))).toBe(false);
  });

  it("refuses duplicates, a non-empty destination, a truncated archive and a missing end", () => {
    const dup = rawArchive([
      { name: "a.json", data: "1" },
      { name: "a.json", data: "2" },
    ]);
    expect(() => unpackSnapshot(dup, join(tmp(), "d1"), { sha256: sha256Hex(dup) })).toThrow(
      /duplicate/,
    );
    const ok = rawArchive([{ name: "a.json", data: "1" }]);
    const full = join(tmp(), "full");
    mkdirSync(full);
    writeFileSync(join(full, "x"), "");
    expect(() => unpackSnapshot(ok, full, { sha256: sha256Hex(ok) })).toThrow(/not empty/);
    const truncated = gzipSync(Buffer.concat([rawHeader("a.json", 4096), Buffer.alloc(512)]));
    expect(() =>
      unpackSnapshot(truncated, join(tmp(), "d2"), { sha256: sha256Hex(truncated) }),
    ).toThrow(SnapshotArchiveError);
    const noEnd = gzipSync(Buffer.concat([rawHeader("a.json", 1), Buffer.alloc(512)]));
    expect(() => unpackSnapshot(noEnd, join(tmp(), "d3"), { sha256: sha256Hex(noEnd) })).toThrow(
      /end marker/,
    );
  });

  it("refuses a corrupted header checksum and caps the unpacked size", () => {
    const tar = Buffer.concat([rawHeader("a.json", 1), Buffer.from("1"), Buffer.alloc(511 + 1024)]);
    tar[0] = "b".charCodeAt(0); // name changed, checksum not
    const bad = gzipSync(tar);
    expect(() => unpackSnapshot(bad, join(tmp(), "d4"), { sha256: sha256Hex(bad) })).toThrow(
      /checksum/,
    );
    const big = rawArchive([{ name: "big.json", data: "x".repeat(4096) }]);
    expect(() =>
      unpackSnapshot(big, join(tmp(), "d5"), { sha256: sha256Hex(big), maxUnpackedBytes: 1024 }),
    ).toThrow(SnapshotArchiveError);
  });

  it("path rule", () => {
    expect(checkEntryPath("http/bodies/abc.gz")).toBe("http/bodies/abc.gz");
    for (const bad of ["", ".", "..", "a//b", "a/", "a b", "ä.json"])
      expect(() => checkEntryPath(bad)).toThrow(SnapshotArchiveError);
  });
});

describe("#849 snapshotArchiveCli", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
  };

  it("packs a complete snapshot and prints sha256 / bytes / files; unpack verifies", () => {
    const root = snapshotTree();
    const file = join(tmp(), "s.tar.gz");
    const a = io();
    expect(archiveCli(["pack", "--dir", root, "--out", file], a.io)).toBe(0);
    const line = JSON.parse(a.out.join("")) as { sha256: string; bytes: number; files: number };
    expect(line.sha256).toBe(sha256Hex(readFileSync(file)));
    expect(line.files).toBe(4);
    const b = io();
    const dest = join(tmp(), "u");
    expect(
      archiveCli(["unpack", "--archive", file, "--dest", dest, "--sha256", line.sha256], b.io),
    ).toBe(0);
    const c = io();
    expect(
      archiveCli(
        ["unpack", "--archive", file, "--dest", join(tmp(), "u2"), "--sha256", "f".repeat(64)],
        c.io,
      ),
    ).toBe(1);
  });

  it("refuses an incomplete capture (never shipped)", () => {
    const a = io();
    expect(
      archiveCli(["pack", "--dir", snapshotTree(false), "--out", join(tmp(), "x.tar.gz")], a.io),
    ).toBe(1);
    expect(a.err.join("")).toMatch(/incomplete/);
    expect(archiveCli(["nope"], io().io)).toBe(2);
  });
});
