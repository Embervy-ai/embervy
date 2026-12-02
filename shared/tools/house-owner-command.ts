import { spawnSync } from "node:child_process";

/** Command-response seam for recorded tests, never selected by CLI or environment. */
export type CommandRunner = (file: string, args: string[], options: {
  encoding: "utf8"; timeout: number; maxBuffer: number; env: Record<string, string>;
}) => { status: number | null; stdout: string; stderr?: string; error?: { code?: string; message?: string } };
export const runCommand: CommandRunner = (file, args, options) => spawnSync(file, args, options);
export const probeOptions = {
  encoding: "utf8" as const, timeout: 5000, maxBuffer: 64 * 1024,
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
};
