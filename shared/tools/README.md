# Embervy Doctor — portable

A single-file health check for an Embervy-based agent stack.
Drop into your agent's directory, set a few env vars, run.

## Quick start

```bash
# from your agent's home directory:
bun embervy-doctor.ts
```

Or explicitly:

```bash
EMBERVY_HOME=/path/to/agent bun embervy-doctor.ts
```

A house installed under the product's previous name keeps the doctor's old
command name next to this file (it forwards to `embervy-doctor.ts`), and the
old setting names are read when the current ones are not set.

## What it checks

| Group | Check | What it tells you |
|---|---|---|
| Core | `EMBERVY_URL` reachable | memory worker responds to /health |
| Core | `EMBERVY_API_KEY` valid | memory worker `/mcp tools/list` accepts the token |
| Core | `RAG_URL` reachable | rag worker responds |
| Core | `RAG_AUTH_TOKEN` valid | rag `/list` accepts the token |
| Security | Memory worker rejects unauth | worker is not fail-open without a token |
| Security | RAG rejects unauth | worker is not fail-open without a token |
| Retrieval | Hybrid search | `/search` returns `mode=hybrid` with vector + bm25 counts |
| Retrieval | FTS5 (BM25) ready | BM25 returns hits for a probe query |
| Retrieval | Reranker active | response includes `reranked: true` |
| Inlet | OpenRouter key accepted | optional `OPENROUTER_API_KEY` is checked with `GET https://openrouter.ai/api/v1/key` (3-second timeout), independently of archive content; 401/403 warns that automatic context is unavailable and names the configuration file and variable, never the value; unset, offline, network errors, timeouts and other HTTP statuses skip |
| Inlet | Inlet returns context | inlet script outputs a context block |
| MCP | MCP servers connected | `claude mcp list` shows servers up (Claude-first; see note) |
| Adapter | Identity doc present (on Brain: loaded once) | Brain's `EMBERVY.md` / `CLAUDE.md` / `AGENTS.md` / your config |
| Adapter | UserPromptSubmit hook wired | inlet hook registered in settings.json |
| Health | State dir writable | bridge / wake-state directory exists & writable |
| Health | Watchdog logging | (optional) watchdog log file present |
| Health | Disk space | used % on `/` and `$EMBERVY_HOME` — `WARN` from 80 %, `FAIL` from 92 %; the fix names the disk reserve `/var/lib/embervy/reserve.img` first when it exists |
| Health | Swap | some swap is active (`WARN` when none — a memory spike then kills processes) |
| Health | No dangerous defaults | no trivial passwords, no `YOUR_` placeholders |
| Health | Push subscriptions | counts stored subscriptions the app would skip; warns without exposing endpoints or hosts, using `EMBERVY_PUSH_RELAY_HOSTS` and `EMBERVY_APP_DATA_DIR` from the app settings; absent app layers skip |

**Status levels:** `OK` (passed), `WARN` (passed but worth a look), `FAIL` (broken),
`SKIP` (intentionally not run, e.g. `--offline` or feature not configured).

**Substrate scope:** the MCP check uses `claude mcp list`. On Brain the
Adapter check reads Brain's own prompt file (`BRAIN_SYSTEM` in brain.env,
`EMBERVY.md` in an Embervy house) and warns when a `CLAUDE.md` or
`AGENTS.md` lies beside it: a pipe head is a `claude` process and would read
both. Otherwise it looks for `CLAUDE.md` and falls back to `AGENTS.md` /
`brain-config.md` if present. Set `ADAPTER_DOC` explicitly for other
substrates.
Alongside the `EMBERVY.md` check, Brain houses get a `BRAIN_NOTES_DIR` directory check, a non-error notice for a missing `NOTES.md` or unset switch, and a warning about Claude Code notes that no head reads anymore and that belong in `notes/`.

**Offline mode & `SKIP`:** `--offline` skips every network check and
records them as `SKIP`. A run with only `SKIP`s and no `WARN`/`FAIL`
returns exit code `0` (PASS) — meaning *the local pieces look healthy*,
not that everything was verified. Read the `skip` count in the summary
line for the full picture.

## House ownership inspection and repair

`bun /path/to/house/shared/tools/house-owner-repair.ts check` (or no command)
inspects ownership without changing anything. The house is found from the
installed tool, even when `EMBERVY_HOME` is unset; an explicit `EMBERVY_HOME`
must resolve to that same house. Run the installed copy, not a downloaded
standalone copy. Linux, Bun, `/proc`, and `/usr/bin/getent` (NSS) are required.

Repair requires two measured facts, not a house-kind marker:

1. **Orphaned owner:** the house directory's non-root uid has **no account in
   NSS**. An existing non-root account is a refusal, not a repair candidate.
2. **Root system service:** the configured app unit is loaded in the **system**
   manager, its `User` is empty or literally `root`, and its resolved
   `WorkingDirectory` is the house or a directory inside it.

Both `check`/`apply` and the doctor use the same service probe. It reads
`EMBERVY_APP_SERVICE` from the process environment, otherwise from the house's
`.env`, as a literal service name (adding `.service` if omitted). There is no
fallback unit name. The file is never executed or expanded; unrelated keys are
ignored. The only other selected key is `EMBERVY_SYSTEMD_SCOPE`: `user` in either
the process environment or house `.env` vetoes repair, even if the other source
says `system`. This deliberately narrow ownership-probe configuration is shared
by the doctor and repair tool, rather than using the doctor's general app-env
and prefix fallbacks described below.

The probe calls `/usr/bin/systemctl --system show` with fixed property arguments,
a five-second timeout and a bounded output buffer. Missing systemctl/systemd,
a missing unit, denied access, a timeout, missing properties, a non-root User,
or an outside/unresolvable WorkingDirectory cannot authorize `apply`. `check`
prints both measurements (including unit, scope, User and WorkingDirectory) and
whether `apply` would work for the current effective uid, with the reason if not.
Only root may apply; there is no bypass flag or test-mode environment switch.
The house directory itself is changed last, and only when every other planned
change succeeded. While it still has the orphan owner, `apply` can simply be run
again after an interruption or a failed entry and works on what is left.

With confirmed service evidence, the doctor warns about orphaned paths with
path, uid, mode and a reference to manual `check`. If the service evidence cannot
be read, it says “could not establish how this house runs” in a `SKIP` line,
without a repair suggestion (not an ownership all-clear). With confirmed service
evidence, existing-account ownership gets a cautious warning without a repair
suggestion. Where the evidence shows an account running the house itself (user
scope, or a unit with its own `User`), account-owned directories get no warning. A warning on a parent or code directory alone is not permission to
change it: this tool never repairs parent folders. These observations do not
classify a house as resident or sandbox.

```bash
bun /path/to/house/shared/tools/house-owner-repair.ts check
# Only after reviewing check and deliberately authorizing the repair, as root:
bun /path/to/house/shared/tools/house-owner-repair.ts apply
# Undo a specific recorded operation, as root:
bun /path/to/house/shared/tools/house-owner-repair.ts back <timestamp>
```

`apply` changes only the orphan uid and, independently, the house gid if that
gid has no group entry. It preserves other IDs, does not traverse symlinks or
other filesystems, never changes modes, and never controls services. Setuid/
setgid candidates and hard-linked files are listed and skipped; the rest can
be repaired, but the command then exits nonzero. Keep independent filesystem
writers idle; this is maintenance, not a defense against hostile concurrent
root processes.

Before any ownership change, a root-owned 0600 JSON rollback list is durably
written beneath `/var/lib/embervy-owner-repair/<house-path-hash>/<timestamp>/`
in root-owned 0700 directories, outside the repaired tree. Paths are encoded
as base64 bytes, so newlines and non-UTF-8 names round-trip. Keep that directory
until rollback is no longer needed. `back` reads only that metadata and restores
recorded IDs on matching, still-root-owned entries with unchanged modes and
expected ownership; reassigned/replaced entries are skipped and counted. A
group-only repair on a non-root-owned file is therefore not automatically
undone. Review skipped entries rather than overwriting their current ownership.
The path of the rollback list is printed before the first change, and `check`
names the lists kept for the house. Each `apply` run writes its own list; `back`
restores every entry of the given list that is still root-owned and unchanged,
whichever run changed it. `apply` repairs only the house directory's own orphan
uid (and gid); entries of other ids without an account stay as they are.
A house directory that already belongs to root while entries below it have a uid
or gid without an account is refused, not reported as done: `check` counts those
entries. If an `apply` of an earlier version (which changed the house directory
first) was interrupted, run `back <timestamp>` for that run and then `apply`
again; in every other case a person must decide.
The rollback limitation and the repeat rule are also printed on unsuccessful
`apply`, including refused operations and caught errors.
The doctor, installer and updater do not invoke `apply` automatically.

## Configuration

All via env. Loaded in order:

1. `$EMBERVY_HOME/.env`
2. `$APP_ENV_FILE`, or `$EMBERVY_HOME/Claude/app/.env` by default
3. `process.env` (fallback)

**Earlier-loaded `.env` values win** for general house settings. For app
checks (password protection and push subscriptions), app-local assignments
instead take precedence over the house `.env`, including explicitly empty
values. `APP_ENV_FILE` replaces the default app env file. Push subscriptions
are read from `EMBERVY_APP_DATA_DIR` or `Claude/app/data`; relative data
directories resolve from `Claude/app`, the app service's working directory.

**Required for online checks:**

- `EMBERVY_URL` — your memory worker URL
- `EMBERVY_API_KEY` — bearer token (must match worker secret)
- `RAG_URL` — your rag worker URL
- `RAG_AUTH_TOKEN` — bearer token (must match worker secret)

**Optional:**

- `EMBERVY_HOME` — your stack root (default: current dir)
- `APP_ENV_FILE` — alternative app .env (default: `Claude/app/.env`)
- `OPENROUTER_API_KEY` — optional inlet classifier key; when set, the full and
  startup checks validate it without generating a completion or printing its value
- `INLET_SCRIPT` — path to your inlet worker (default:
  `$EMBERVY_HOME/Claude/scripts/inlet-worker.ts`)
- `ADAPTER_DOC` — identity doc path (default on Brain: its `BRAIN_SYSTEM`;
  otherwise tries `CLAUDE.md`, `AGENTS.md`, `brain-config.md` in `$EMBERVY_HOME`)
- `INLET_HOOK_SETTINGS` — path to settings.json holding the inlet hook
  (default: tries `$EMBERVY_HOME/.claude/settings.json` and
  `$EMBERVY_HOME/.claude/settings.local.json`; shared user hooks do not count)
- `STATE_DIR` — your bridge/state directory (default: `$EMBERVY_HOME/state`)
- `WATCHDOG_LOG` — optional watchdog log path (silent if unset)
- `DOCTOR_PROBE_QUERY` — search term used for the hybrid-search test
  (default: `"the"` — present in any populated archive). Set to a
  stack-specific term (e.g. a agent's name) to test for a known
  expected hit.
- `DOCTOR_STATUS_FILE` — if set, the run writes a JSON status snapshot
  to this path (handy for app/cron integration with a background heartbeat)

## Startup house check

`bun shared/tools/embervy-doctor.ts --startup --json` always emits JSON and has
an overall 20-second budget (the worker is stopped after 19 seconds). It checks
core memory and chronicle endpoints and credentials, bridge directory access,
adapter and inlet wiring, the optional OpenRouter key, MCP configuration, identity
and hearing. The OpenRouter check only validates the key and makes no model call.
Startup does not spend a model turn or launch a retrieval probe; the full doctor tests those.
Every non-OK startup entry includes `id`, `label`, `detail` and `fix`, including
intentional skips. Existing status names stay `OK`, `WARN`, `FAIL`, `SKIP`.

`identity` fails when the house's identity/system file is missing, empty or only
whitespace. It uses `ADAPTER_DOC`, then Brain's `BRAIN_SYSTEM` on Brain, otherwise
the existing `CLAUDE.md` / `AGENTS.md` / `brain-config.md` resolution.
`hear` skips when `EMBERVY_HEAR_URL` is unset or offline. Otherwise it probes that
address with HEAD (2xx or 405 proves it answers), without sending audio;
transcription itself is not tested. Unreachable or failing services get a fix.

## Claude sign-in and program age

`claude.signin-ends` reads one date from Claude Code's stored sign-in: the day after which only a new
sign-in helps. It warns ten days ahead. `claude.program-age` stays silent while the installed Claude Code
is younger than three weeks; after that it asks the npm registry for the stable version number and warns
when a newer one is out. Nothing is updated by itself.

## Weather freshness

Claude Code's inlet uses `weather.ts` on demand, with a 15-minute result cache;
that is not a timer that fetches weather every 15 minutes. Brain refreshes its
weather cache every 30 minutes. Both need weather enabled and a location; on
failure they retain the existing fallback behavior, not a guaranteed fresh line.

## Modes

```bash
bun embervy-doctor.ts            # full online check
bun embervy-doctor.ts --offline  # local checks only (no network)
bun embervy-doctor.ts --verbose  # split rollup checks into one line each
bun embervy-doctor.ts --json     # machine-readable for CI/automation
```

Exit codes: `0` PASS, `1` PASS WITH WARNINGS, `2` FAIL.

## Background heartbeat + status badge (optional)

If you run an app/chat layer alongside your agent, you can wire the
doctor into it as a passive health indicator — a small coloured dot that
turns green/yellow/red based on the last automatic check.

The doctor writes its result to a JSON status file when invoked with
`DOCTOR_STATUS_FILE` set:

```bash
DOCTOR_STATUS_FILE=/path/to/state/doctor-status.json \
  bun embervy-doctor.ts --json --verbose
```

Status file shape:

```json
{
  "state": "ok",                          // "ok" | "warn" | "fail"
  "summary": { "pass": 16, "warn": 0, "fail": 0, "skip": 0 },
  "result": "PASS",
  "checks": [ ... ],
  "checked_at": "2026-05-19T15:30:00Z"
}
```

**Cron / systemd timer (run every 6 hours):**

```cron
0 */6 * * * DOCTOR_STATUS_FILE=/path/state/doctor-status.json \
  bun /path/tools/embervy-doctor.ts --json --verbose >/dev/null
```

Or as a systemd timer pair (`embervy-doctor.service` + `embervy-doctor.timer`
with `OnUnitActiveSec=6h`).

**App integration:** in your chat/app UI, read the status file (or expose
it via an internal API endpoint), then render a small dot on a "doctor"
button:

- `state: "ok"` → green dot (everything is fine)
- `state: "warn"` → yellow dot (something to look at)
- `state: "fail"` → red dot (something is broken)
- file missing / older than expected → gray / "unknown"

Optional: on a manual click, run the doctor live (`--json`) and push
the new state to the UI via WebSocket; on degradation (`ok → warn` or
`ok → fail`), trigger a push notification so the user sees it without
having to open the app.

The dot turns the doctor from "tool you remember to run" into "passive
heartbeat that warns you when something drifts." Especially useful when
the agent runs unattended overnight.

## What it does NOT do

- Log or echo secret values — only `present (length N)` / `missing`
- Touch foreign agents' material (no cross-stack reads)
- Read memory D1 data directly (use the memory tools for that)
- Trigger writes / uploads / deletes — read-only health check

## Requires

- [Bun](https://bun.sh) (any recent version)
- An Embervy stack (memory worker + rag worker + inlet)
- `claude` CLI on PATH if you want the MCP check to run (otherwise it
  reports as WARN — non-blocking)
