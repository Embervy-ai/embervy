// Test support: which house sources exist, and which of them import the installer.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const INSTALLER_DIR = "shared/tools/installer/";
const PRODUCT_DIRS = ["Brain", "Claude", "shared"];

// A house installed from a package is not a Git repository; its product folders are walked instead.
export function houseSources(root: string): string[] {
  const dirs = PRODUCT_DIRS.filter(dir => existsSync(join(root, dir)));
  const git = Bun.spawnSync(["git", "ls-files", "-z", "--", ...dirs], { cwd: root, stderr: "ignore" });
  const tracked = git.exitCode === 0 ? git.stdout.toString().split("\0").filter(Boolean) : [];
  // An untracked copy inside some other repository lists nothing; it is walked as well.
  if (tracked.length) return tracked;
  const skip = new Set(["node_modules", "logs", "state", "data", ".git", ".runtime", "extensions"]);
  const walk = (dir: string): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return skip.has(entry.name) ? [] : walk(path);
    return entry.isFile() ? [path] : [];
  });
  return dirs.flatMap(walk);
}

export function installerImports(root: string, files: string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    if (file.startsWith(INSTALLER_DIR) || !/\.[cm]?[jt]sx?$/.test(file) || !existsSync(resolve(root, file))) continue;
    // The import scanner stops at an interpreter line, and many house programs start with one.
    const source = readFileSync(resolve(root, file), "utf8").replace(/^#![^\n]*/, "");
    const transpiler = new Bun.Transpiler({ loader: file.endsWith(".tsx") ? "tsx" : /\.[cm]?ts$/.test(file) ? "ts" : "jsx" });
    const imports = transpiler.scanImports(source).map(entry => entry.path);
    // Bun's runtime scan omits type-only imports/exports. They cross the boundary too.
    for (const match of source.matchAll(/^\s*(?:import|export)\s+type\b[^;]*?\bfrom\s*["']([^"']+)["']/gm)) imports.push(match[1]);
    for (const specifier of imports) {
      const target = specifier.startsWith(".") ? relative(root, resolve(root, dirname(file), specifier)).replaceAll("\\", "/") : specifier;
      if (target === INSTALLER_DIR.slice(0, -1) || target.startsWith(INSTALLER_DIR)) violations.push(`${file}: ${specifier}`);
    }
  }
  return violations;
}
