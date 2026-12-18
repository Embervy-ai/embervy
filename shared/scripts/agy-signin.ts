// The Antigravity CLI owns OAuth credentials; only login links and status leave it.
import { join, isAbsolute } from "node:path";
import { envLine } from "./env-file";
import { tmuxCommand } from "./house-runtime";
import type { Runner } from "./claude-signin";

export const AGY_INSTALL_URL = "https://antigravity.google/cli/install.sh";
export const AGY_DEFAULT_GEMINI_DIR = ".gemini-brain";
export const AGY_DEFAULT_APP_DATA_DIR = "antigravity-cli";
export const AGY_LOGIN_SESSION = "embervy-agy-login";
export const AGY_HEAD_ENV_KEYS = [
  "BRAIN_AGY_BIN", "BRAIN_AGY_CWD", "BRAIN_AGY_GEMINI_DIR", "BRAIN_AGY_MCP_RELAY",
  "BRAIN_AGY_RELAY_DIR", "BRAIN_AGY_RELAY_RUNTIME", "BRAIN_AGY_HOUSE_TOOLS",
  "BRAIN_AGY_BUILTIN_TOOLS", "BRAIN_AGY_DISALLOWED_TOOLS", "BRAIN_AGY_SELF_TURNS", "BRAIN_AGY_LOGIN_CHECK",
];

export function agyHeadEnvLines(existing: Record<string, string | undefined>, opts: {
  bin: string; houseDir: string; stateDir: string; bunPath: string; geminiDir?: string;
}): string[] {
  const values = [opts.bin, opts.houseDir, opts.geminiDir || AGY_DEFAULT_GEMINI_DIR, "on",
    join(opts.stateDir, "agy-relay"), opts.bunPath, "on", "allow", "swarm,run_workflow", "on", "1"];
  return AGY_HEAD_ENV_KEYS.flatMap((key, i) => {
    if (existing[key]?.trim()) return [];
    const value = values[i]!;
    if (/[\x00-\x1f\x7f-\x9f]/.test(value)) throw new Error("Invalid head setting");
    return [envLine(key, value)];
  });
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const ENSURE_HOME = 'HOME="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"; export HOME; ';
const HOUSE_SOCKET = process.env.EMBERVY_TMUX_SOCKET || process.env.BRAIN_TMUX_SOCKET || "";
const TMUX = tmuxCommand([], HOUSE_SOCKET ? `embervy-login-${HOUSE_SOCKET}` : "embervy-login");
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export type AgyWait = {
  pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>;
  bin?: string; geminiDir?: string; appDataDir?: string; installIfMissing?: boolean;
};

export function extractAgySignInUrl(screen: string): string | null {
  const plain = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  return plain.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>\x00-\x1f\x7f]+/)?.[0] ?? null;
}

export function validAgyCode(input: string): boolean {
  // Check before trimming so a trailing Enter or other control character is not accepted.
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(input)) return false;
  const code = input.trim();
  if (code.length < 8 || code.length > 2048 || code.startsWith("-")) return false;
  if (code.startsWith("https://")) {
    if (/\s/.test(code)) return false;
    try {
      const url = new URL(code);
      return url.origin === "https://antigravity.google" && url.pathname === "/oauth-callback" &&
        !url.username && !url.password && !url.hash && !!url.searchParams.get("code") &&
        !/[\x00-\x1f\x7f-\x9f]/.test(url.searchParams.get("code")!);
    } catch { return false; }
  }
  return /^[A-Za-z0-9._~][A-Za-z0-9._~/+=-]*$/.test(code);
}

export function agyTokenPathExpr(geminiDir = AGY_DEFAULT_GEMINI_DIR, appDataDir = AGY_DEFAULT_APP_DATA_DIR): string {
  const dir = geminiDir.trim() || AGY_DEFAULT_GEMINI_DIR;
  const suffix = join(dir, appDataDir.trim() || AGY_DEFAULT_APP_DATA_DIR, "antigravity-oauth-token");
  return isAbsolute(dir) ? quote(suffix) : `"$HOME"/${quote(suffix)}`;
}

export async function agyBinaryPath(t: Runner, configured?: string): Promise<string | null> {
  const candidates = [
    ...(configured?.trim() ? [`p=${quote(configured.trim())}; if ! test -x "$p"; then p=$(command -v -- "$p"); fi`] : []),
    'p="$HOME/.local/bin/agy"', 'p=$(command -v agy)',
  ];
  for (const candidate of candidates) {
    const result = await t.run(["bash", "-c", `${ENSURE_HOME}${candidate}; if test -n "$p" && test -x "$p"; then printf '%s' "$p"; else exit 1; fi`], { timeoutMs: 15_000 });
    if (result.code === 0 && result.out.trim() && !/[\r\n\0]/.test(result.out.trim())) return result.out.trim();
  }
  return null;
}

export async function ensureAgyInstalled(t: Runner, configured?: string): Promise<{ ok: true; bin: string } | { ok: false; error: string }> {
  try {
    const present = await agyBinaryPath(t, configured);
    if (present) return { ok: true, bin: present };
    const installed = await t.run(["bash", "-o", "pipefail", "-c", `${ENSURE_HOME}curl -fsSL ${AGY_INSTALL_URL} | sh`], { timeoutMs: 120_000 });
    if (installed.code !== 0) return { ok: false, error: "installFailed" };
    const bin = await agyBinaryPath(t, configured);
    return bin ? { ok: true, bin } : { ok: false, error: "installFailed" };
  } catch { return { ok: false, error: "installFailed" }; }
}

export async function agySignedIn(t: Runner, opts: { bin?: string; geminiDir?: string; appDataDir?: string } = {}): Promise<{ signedIn: boolean; bin: string | null }> {
  const bin = await agyBinaryPath(t, opts.bin);
  if (!bin) return { signedIn: false, bin: null };
  const token = await t.run(["bash", "-c", `${ENSURE_HOME}test -s ${agyTokenPathExpr(opts.geminiDir, opts.appDataDir)}`], { timeoutMs: 15_000 });
  return { signedIn: token.code === 0, bin };
}

async function screen(t: Runner): Promise<string> {
  const result = await t.run([...TMUX, "capture-pane", "-p", "-J", "-t", AGY_LOGIN_SESSION], { timeoutMs: 15_000 });
  return result.code === 0 ? result.out : "";
}
async function tokenStamp(t: Runner, wait: AgyWait): Promise<string> {
  // Only metadata and a digest are returned, never the token contents.
  const result = await t.run(["bash", "-c", `${ENSURE_HOME}f=${agyTokenPathExpr(wait.geminiDir, wait.appDataDir)}; if test -s "$f"; then stat -c "%i:%s:%y:%z" -- "$f" && sha256sum < "$f"; else printf missing; fi`], { timeoutMs: 15_000 });
  if (result.code !== 0 || !result.out.trim()) throw new Error("Token status unavailable");
  return result.out.trim();
}
const plainScreen = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
// CLI versions may prefix result lines with timestamps, colors or status symbols.
const failed = (text: string) => /\b(?:login (?:failed|cancelled|canceled)\b|invalid_grant\b|Error:)/i.test(plainScreen(text));
const succeeded = (text: string) => /\b(?:login successful|successfully (?:logged|signed) in|authentication successful|successfully authenticated)\b/i.test(plainScreen(text));

export async function startAgySignIn(t: Runner, wait: AgyWait = {}): Promise<{ ok: true; url: string; bin: string } | { ok: false; error: string }> {
  try {
    const installed = wait.installIfMissing === false ? null : await ensureAgyInstalled(t, wait.bin);
    if (installed && !installed.ok) return installed;
    const bin = installed?.ok ? installed.bin : await agyBinaryPath(t, wait.bin);
    if (!bin) return { ok: false, error: "notInstalled" };
    await t.run([...TMUX, "kill-session", "-t", AGY_LOGIN_SESSION], { timeoutMs: 15_000 });
    const command = `${ENSURE_HOME}${quote(bin)} acp --gemini-dir ${quote(wait.geminiDir?.trim() || AGY_DEFAULT_GEMINI_DIR)}${wait.appDataDir?.trim() ? ` --app-data-dir ${quote(wait.appDataDir.trim())}` : ""} --login; sleep 900`;
    const login = [...TMUX, "new-session", "-d", "-s", AGY_LOGIN_SESSION, "-x", "400", "-y", "50", "bash", "-c", command];
    // systemd performs another dollar expansion even inside shell quotes.
    const started = await t.run(t.userServices
      ? ["systemd-run", "--user", "--collect", "--service-type=forking", "--setenv=PATH", "--setenv=TMUX_TMPDIR", "--", ...login.map(arg => arg.replaceAll("$", "$$$$"))]
      : login, { timeoutMs: 20_000 });
    if (started.code !== 0) return { ok: false, error: "startFailed" };
    const pollMs = Math.max(1, wait.pollMs ?? 500);
    for (let waited = 0; waited <= (wait.timeoutMs ?? 30_000); waited += pollMs) {
      const current = await screen(t);
      if (failed(current)) return { ok: false, error: "loginFailed" };
      const url = extractAgySignInUrl(current);
      if (url) return { ok: true, url, bin };
      await (wait.sleep ?? pause)(pollMs);
    }
    return { ok: false, error: "noLink" };
  } catch { return { ok: false, error: "startFailed" }; }
}

export async function finishAgySignIn(t: Runner, codeOrUrl: string, wait: AgyWait = {}): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  try {
    if (!validAgyCode(codeOrUrl)) return { ok: false, error: "invalidCode" };
    const before = await screen(t);
    if (!extractAgySignInUrl(before)) return { ok: false, error: "notWaiting" };
    if (failed(before)) return { ok: false, error: "loginFailed" };
    const stamp = await tokenStamp(t, wait);
    const buffer = `login-${crypto.randomUUID()}`;
    try {
      const loaded = await t.run([...TMUX, "load-buffer", "-b", buffer, "-"], { timeoutMs: 15_000, stdin: codeOrUrl.trim() });
      if (loaded.code !== 0) return { ok: false, error: "finishFailed" };
      const pasted = await t.run([...TMUX, "paste-buffer", "-d", "-b", buffer, "-t", AGY_LOGIN_SESSION], { timeoutMs: 15_000 });
      if (pasted.code !== 0) return { ok: false, error: "finishFailed" };
    } finally {
      await t.run([...TMUX, "delete-buffer", "-b", buffer], { timeoutMs: 15_000 }).catch(() => {});
    }
    const enter = await t.run([...TMUX, "send-keys", "-t", AGY_LOGIN_SESSION, "Enter"], { timeoutMs: 15_000 });
    if (enter.code !== 0) return { ok: false, error: "finishFailed" };
    const pollMs = Math.max(1, wait.pollMs ?? 1_000);
    for (let waited = 0; waited <= (wait.timeoutMs ?? 45_000); waited += pollMs) {
      await (wait.sleep ?? pause)(pollMs);
      const current = await screen(t);
      if (failed(current)) return { ok: false, error: "loginFailed" };
      const after = await tokenStamp(t, wait);
      if ((after !== "missing" && after !== stamp) || (succeeded(current) && !succeeded(before))) {
        await t.run([...TMUX, "kill-session", "-t", AGY_LOGIN_SESSION], { timeoutMs: 15_000 });
        return { ok: true, detail: "done" };
      }
    }
    return { ok: false, error: "unconfirmed" };
  } catch {
    // A runner exception can contain the submitted credential. Never forward it.
    return { ok: false, error: "finishFailed" };
  }
}
