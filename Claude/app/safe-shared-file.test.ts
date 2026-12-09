import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, renameSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { SafeSharedFiles, validSharedFilename } from "./safe-shared-file";
import { fileViewer, rawFileHeaders } from "./file-viewer";

const roots: string[] = [], readers: SafeSharedFiles[] = [];
afterEach(() => {
  for (const reader of readers.splice(0)) reader.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(withShared = true) {
  const root = mkdtempSync(join(tmpdir(), "shared-unit-")); roots.push(root);
  const data = join(root, "data"), shared = join(data, "shared");
  mkdirSync(data);
  if (withShared) mkdirSync(shared);
  const reader = new SafeSharedFiles(data); readers.push(reader);
  return { root, data, shared, reader };
}

test("dedicated regular files remain shareable, including empty and binary files", async () => {
  const f = fixture();
  for (const name of ["report.txt", "file with spaces.md", "empty.bin"]) {
    writeFileSync(join(f.shared, name), name === "empty.bin" ? "" : "synthetic shared content");
    expect(await (await f.reader.read(name))!.text()).toBe(name === "empty.bin" ? "" : "synthetic shared content");
  }
  writeFileSync(join(f.shared, "image.png"), new Uint8Array([0, 128, 255]));
  const blob = (await f.reader.read("image.png"))!;
  expect(blob.type).toBe("image/png");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
});

test("missing paths, invalid names, directories, symlinks and pipes fail closed; a hard link is an ordinary file", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "private.txt"), "synthetic private fixture");
  symlinkSync(join(f.root, "private.txt"), join(f.shared, "link.txt"));
  symlinkSync("absent.txt", join(f.shared, "dangling.txt"));
  linkSync(join(f.root, "private.txt"), join(f.shared, "hard.txt"));
  mkdirSync(join(f.shared, "directory.txt"));
  const fifo = spawnSync("mkfifo", [join(f.shared, "pipe.txt")]);
  expect(fifo.status).toBe(0);
  expect(await (await f.reader.read("hard.txt"))!.text()).toBe("synthetic private fixture");
  for (const name of ["missing.txt", "link.txt", "dangling.txt", "directory.txt", "pipe.txt",
    "", "..", "../private.txt", "/private.txt", ".hidden", "a\\b", "a\u0000b", "a\nb"]) {
    expect(await f.reader.read(name)).toBeNull();
  }
});

test("the shared directory itself must be a real directory, also behind an aliased data path", async () => {
  const f = fixture(false);
  const other = join(f.root, "other"); mkdirSync(other);
  writeFileSync(join(other, "note.txt"), "fixture");
  symlinkSync(other, f.shared);
  expect(await f.reader.read("note.txt")).toBeNull();
  const alias = join(f.root, "alias"); symlinkSync(f.data, alias);
  const aliased = new SafeSharedFiles(alias); readers.push(aliased);
  expect(await aliased.read("note.txt")).toBeNull();
  const parentAlias = join(f.root, "parent-alias"); symlinkSync(f.root, parentAlias);
  const ancestor = new SafeSharedFiles(join(parentAlias, "data")); readers.push(ancestor);
  expect(await ancestor.read("note.txt")).toBeNull();
});

test("a data directory configured through a symlink serves its real shared directory", async () => {
  const f = fixture();
  writeFileSync(join(f.shared, "note.txt"), "behind alias");
  const alias = join(f.root, "alias"); symlinkSync(f.data, alias);
  const aliased = new SafeSharedFiles(alias); readers.push(aliased);
  expect(await (await aliased.read("note.txt"))!.text()).toBe("behind alias");
  const parentAlias = join(f.root, "parent-alias"); symlinkSync(f.root, parentAlias);
  const ancestor = new SafeSharedFiles(join(parentAlias, "data")); readers.push(ancestor);
  expect(await (await ancestor.read("note.txt"))!.text()).toBe("behind alias");
});

test("a served file is lazy, sized and answers byte ranges through the server", async () => {
  const f = fixture();
  const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
  writeFileSync(join(f.shared, "clip.mp3"), bytes);
  const file = (await f.reader.read("clip.mp3"))!;
  expect(file.size).toBe(bytes.length);
  expect(file.type).toBe("audio/mpeg");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => new Response((await f.reader.read("clip.mp3"))!) });
  try {
    const part = await fetch(`http://127.0.0.1:${server.port}/`, { headers: { range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 10-19/${bytes.length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(10, 20));
    const whole = await fetch(`http://127.0.0.1:${server.port}/`);
    expect((await whole.arrayBuffer()).byteLength).toBe(bytes.length);
  } finally { server.stop(true); }
});

test("a later or replaced real shared directory is allowed, but data stays bound", async () => {
  const f = fixture(false);
  expect(await f.reader.read("note.txt")).toBeNull();
  mkdirSync(f.shared); writeFileSync(join(f.shared, "note.txt"), "original");
  expect(await (await f.reader.read("note.txt"))!.text()).toBe("original");
  renameSync(f.shared, join(f.data, "old-shared"));
  mkdirSync(f.shared); writeFileSync(join(f.shared, "note.txt"), "replacement");
  expect(await (await f.reader.read("note.txt"))!.text()).toBe("replacement");
  renameSync(f.data, join(f.root, "old-data"));
  mkdirSync(f.shared, { recursive: true }); writeFileSync(join(f.shared, "note.txt"), "new data");
  expect(await f.reader.read("note.txt")).toBeNull();
});

test("the check runs on an opened handle; the served file is the current regular file of that name", async () => {
  const f = fixture();
  const path = join(f.shared, "note.txt"); writeFileSync(path, "original");
  const handle = (await f.reader.open("note.txt"))!;
  try {
    renameSync(path, join(f.shared, "old.txt"));
    writeFileSync(path, "replacement");
    // The checked handle keeps the file it validated.
    expect(await handle.readFile("utf8")).toBe("original");
  } finally { await handle.close(); }
  // Serving is lazy and streamed: it follows the name, like any file the house rewrites.
  const served = (await f.reader.read("note.txt"))!;
  expect(await served.text()).toBe("replacement");
});

test("an entry swapped for a link after the check is refused on the next request, and errors carry no path", async () => {
  const f = fixture(), path = join(f.shared, "note.txt");
  writeFileSync(path, "checked file");
  writeFileSync(join(f.root, "outside.txt"), "outside");
  expect(await f.reader.read("note.txt")).not.toBeNull();
  rmSync(path); symlinkSync(join(f.root, "outside.txt"), path);
  expect(await f.reader.read("note.txt")).toBeNull();
  const response = await route(f.reader)(context("note.txt"));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not found" });
});

test("deletion still revokes a public file and directory symlink substitution fails closed", async () => {
  const f = fixture(), path = join(f.shared, "note.txt");
  writeFileSync(path, "fixture");
  expect(await f.reader.read("note.txt")).not.toBeNull();
  rmSync(path);
  expect(await f.reader.read("note.txt")).toBeNull();
  renameSync(f.shared, join(f.data, "previous"));
  symlinkSync(join(f.data, "previous"), f.shared);
  expect(await f.reader.read("note.txt")).toBeNull();
});

test("real directory replacement recovers after deletion or symlink refusal without leaking descriptors", async () => {
  const f = fixture(), count = () => readdirSync("/proc/self/fd").length;
  writeFileSync(join(f.shared, "note.txt"), "first");
  expect(await (await f.reader.read("note.txt"))!.text()).toBe("first");
  const before = count();
  for (let i = 0; i < 10; i++) {
    rmSync(f.shared, { recursive: true });
    expect(await f.reader.read("note.txt")).toBeNull();
    symlinkSync(f.root, f.shared);
    expect(await f.reader.read("note.txt")).toBeNull();
    rmSync(f.shared);
    mkdirSync(f.shared); writeFileSync(join(f.shared, "note.txt"), String(i));
    expect(await (await f.reader.read("note.txt"))!.text()).toBe(String(i));
  }
  expect(count()).toBe(before + 10); // Replaced directory handles are held for the grace period.
  f.reader.close();
  expect(count()).toBe(before - 2);
});

test("lazy files keep their issuing directory across repeated rebinding; retirement lasts 60 seconds", async () => {
  const f = fixture();
  writeFileSync(join(f.shared, "note.txt"), "original lazy file");
  const lazy = (await f.reader.read("note.txt"))!;
  const callbacks: (() => void)[] = [], deadlines: number[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
    callbacks.push(fn); deadlines.push(ms); return { unref() {} };
  }) as any);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
  try {
    for (let i = 0; i < 3; i++) {
      renameSync(f.shared, join(f.data, `old-${i}`));
      mkdirSync(f.shared); writeFileSync(join(f.shared, "note.txt"), `replacement-${i}`);
      expect(await (await f.reader.read("note.txt"))!.text()).toBe(`replacement-${i}`);
    }
    expect(await lazy.text()).toBe("original lazy file");
    expect(deadlines).toEqual([60000, 60000, 60000]);
    const count = () => readdirSync("/proc/self/fd").length, before = count();
    callbacks.shift()!();
    expect(count()).toBe(before - 1);
    f.reader.close();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(count()).toBe(before - 5); // two retired plus active shared/data, plus expired one
  } finally { timer.mockRestore(); clear.mockRestore(); }
});

test("successful and refused reads close their per-file descriptors", async () => {
  const f = fixture(); writeFileSync(join(f.shared, "note.txt"), "fixture");
  mkdirSync(join(f.shared, "dir"));
  const count = () => readdirSync("/proc/self/fd").length;
  await f.reader.read("note.txt");
  const before = count();
  for (let i = 0; i < 30; i++) {
    await f.reader.read("note.txt"); await f.reader.read("dir"); await f.reader.read("missing");
  }
  expect(count()).toBe(before);
});

// Exercise the actual route body without starting the app or opening a listener.
const server = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
function route(reader: SafeSharedFiles) {
  const body = server.slice(server.indexOf('app.get("/share/:filename",'), server.indexOf('app.get("/api/images/:filename",'));
  return new Function("sharedFiles", "validSharedFilename", "fileViewer", "rawFileHeaders", "servedInline", "DOWNLOAD_HEADERS", "CONTENT_SECURITY_POLICY",
    'let handler; const app = { get: (_path, fn) => { handler = fn; } };\n' + body.replace("const headers: Record<string, string>", "const headers") + "\nreturn handler;")(
    reader, validSharedFilename, fileViewer, rawFileHeaders,
    (name: string) => /\.(txt|md|json|pdf|png)$/.test(name),
    { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" }, "default-src 'self'",
  );
}
function context(filename: string, accept = "", raw?: string) {
  return { req: { param: () => filename, header: () => accept, query: () => raw },
    json: (body: unknown, status: number) => Response.json(body, { status }) };
}

test("public route keeps raw, viewer, download and punctuation behavior; errors contain no paths", async () => {
  const f = fixture(), handle = route(f.reader);
  writeFileSync(join(f.shared, "note.txt"), "<synthetic>");
  writeFileSync(join(f.shared, "active.html"), "synthetic active file");
  for (const suffix of ["", ")."]) {
    const response = await handle(context("note.txt" + suffix, "text/html", "1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(await response.text()).toBe("<synthetic>");
  }
  const viewer = await handle(context("note.txt", "text/html"));
  expect(viewer.headers.get("Cache-Control")).toBe("no-store");
  expect(await viewer.text()).toContain("&lt;synthetic&gt;");
  const download = await handle(context("active.html"));
  expect(download.headers.get("Content-Disposition")).toBe("attachment");
  expect(download.headers.get("Content-Type")).toBe("application/octet-stream");
  for (const [name, status, message] of [["missing.txt", 404, "not found"], ["../private.txt", 400, "bad filename"]] as const) {
    const response = await handle(context(name));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: message });
  }
  expect(server).toContain('if (path.startsWith("/share/")) return publicNext();');
});
