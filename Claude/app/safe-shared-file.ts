import { constants, openSync, closeSync, fstatSync, realpathSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";

export function validSharedFilename(name: string): boolean {
  return !!name && name !== "." && !name.startsWith(".") && !name.includes("..")
    && !/[\\/\u0000-\u001f\u007f-\u009f]/.test(name);
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** The data directory is operator configuration and may legitimately sit behind
 * a symlink (a mounted volume, a relocated state folder): resolve it once, then
 * hold it by descriptor. Only the components below it, which the house itself
 * can write, are opened without following links. Linux only: the proc fd
 * directory gives openat-style anchoring; other platforms fail closed. */
function openDirectory(path: string): number {
  if (process.platform !== "linux") throw new Error("Shared files unavailable");
  const fd = openSync(realpathSync(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error("Shared files unavailable");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Bind the configured data directory once. Rebind shared when replaced by a
 * real directory under that same data directory; reject symlinks. Missing
 * shared directories may be created by the normal sharing tool later; we never
 * create them, follow symlinks or fall back to the request's filesystem path.
 * The caller owns this reader for the lifetime of the app. */
export class SafeSharedFiles {
  private dataFd: number | undefined;
  private sharedFd: number | undefined;
  private readonly retired = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly openedDirectories = new WeakMap<FileHandle, number>();

  private retire(fd: number): void {
    const timer = setTimeout(() => {
      this.retired.delete(fd);
      closeSync(fd);
    }, 60_000);
    timer.unref();
    this.retired.set(fd, timer);
  }

  private readonly dataPath: string;

  constructor(dataDirectory: string) {
    this.dataPath = resolve(dataDirectory);
    try {
      this.dataFd = openDirectory(this.dataPath);
      this.bindShared();
    } catch { /* Fail closed without exposing filesystem errors or paths. */ }
  }

  private bindShared(): number | undefined {
    if (this.sharedFd === undefined && this.dataFd !== undefined) {
      try { this.sharedFd = openSync(`/proc/self/fd/${this.dataFd}/shared`, directoryFlags); }
      catch { /* A missing directory can become available later. */ }
    }
    return this.sharedFd;
  }

  private bindingIsCurrent(): boolean {
    let data: number | undefined, shared: number | undefined;
    try {
      if (this.dataFd === undefined || this.sharedFd === undefined) return false;
      // Renaming/deleting a share directory must not keep old links public.
      // These handles only verify the name binding; file access still uses the
      // pinned directory, so swapping names cannot redirect the actual open.
      data = openDirectory(this.dataPath);
      shared = openSync(`/proc/self/fd/${data}/shared`, directoryFlags);
      const same = (a: number, b: number) => {
        const x = fstatSync(a), y = fstatSync(b);
        return x.dev === y.dev && x.ino === y.ino;
      };
      if (!same(data, this.dataFd)) return false;
      if (!same(shared, this.sharedFd)) {
        this.retire(this.sharedFd);
        this.sharedFd = shared;
        shared = undefined; // Transfer the checked O_NOFOLLOW directory handle.
      }
      return true;
    } catch {
      return false;
    } finally {
      if (shared !== undefined) closeSync(shared);
      if (data !== undefined) closeSync(data);
    }
  }

  /** An opened, checked regular file. Caller must close it, even on read failure.
   * A hard link is an ordinary regular file in this directory and is served.
   * O_NONBLOCK prevents a substituted FIFO from blocking before fstat rejects it. */
  async open(filename: string): Promise<FileHandle | null> {
    if (!validSharedFilename(filename)) return null;
    if (this.bindShared() === undefined || !this.bindingIsCurrent()) return null;
    const directory = this.sharedFd;
    let file: FileHandle | undefined;
    try {
      file = await open(`/proc/self/fd/${directory}/${filename}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("Not a shared file");
      this.openedDirectories.set(file, directory!);
      return file;
    } catch {
      await file?.close().catch(() => {});
      return null;
    }
  }

  /** The file to serve, or null. The name is checked first on an opened handle:
   * a regular file directly inside the pinned shared directory, not a link, a
   * directory or a pipe. The answer is then a lazy file addressed through the
   * same pinned directory, so the server streams it (constant memory for any
   * size) and answers byte ranges, which media players on phones require.
   * Between check and send the house could still swap the entry; that gains it
   * nothing, since whoever can write this directory can copy any file it can
   * read into it. Errors stay generic and carry no path. */
  async read(filename: string): Promise<Blob | null> {
    const file = await this.open(filename);
    if (!file) return null;
    // A concurrent read can rebind shared while open()/close() is awaiting.
    const directory = this.openedDirectories.get(file)!;
    await file.close().catch(() => {});
    return Bun.file(`/proc/self/fd/${directory}/${filename}`);
  }

  close(): void {
    for (const [fd, timer] of this.retired) { clearTimeout(timer); closeSync(fd); }
    this.retired.clear();
    if (this.sharedFd !== undefined) closeSync(this.sharedFd);
    if (this.dataFd !== undefined) closeSync(this.dataFd);
    this.sharedFd = this.dataFd = undefined;
  }
}
