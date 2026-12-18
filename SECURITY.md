# Security

Embervy is a personal-memory continuity stack. By design it stores the
full conversational history of an agent. Treat it as you would treat a
journal database.

## Threat model

The default deployment assumes:

- **You trust your Cloudflare account.** Hot memory and generated/kept
  memory images live in D1 (`images_data`), embeddings in Vectorize,
  generated videos and legacy archive blobs in R2 (`embervy-archive`),
  and full transcripts in R2 (`rag-storage`). App chat uploads stay local
  on the VPS in `data/images/`.
- **You trust OpenRouter when `OPENROUTER_API_KEY` is set.** On the house
  server, the inlet classifier and the Claude Code reply gateway send to
  `openrouter.ai` (fixed). On the memory worker, `OPENROUTER_API_KEY`
  authenticates the nightly daemon (which uses OpenRouter by default, or
  `DAEMON_LLM_URL` if set) and the OpenRouter `imagine` route (fixed to
  `openrouter.ai`). The dream worker uses its own `OPENROUTER_API_KEY`
  secret against OpenRouter. Do not place a non-OpenRouter key in the
  house `OPENROUTER_API_KEY`. Use a model and provider you're comfortable
  showing this content.
- **You expose the app via cloudflared.** The app binds 127.0.0.1 by
  default and the tunnel is the way in from outside. Same-host requests
  get no implicit trust: by default (`EMBERVY_TRUST_SAME_HOST` unset or
  `false`) every HTTP request must present a valid session cookie or the
  role-specific bearer token required by the route, whether or not it
  carries the `cf-ray` / `cf-connecting-ip` headers:
  - Human browser / PWA routes: HMAC-signed session cookie (`APP_PASSWORD`
    + `APP_SESSION_SECRET`). Decisions on approval cards and house
    questions always require a signed-in human session.
  - Internal agent/runtime routes (`/api/internal/*`, plus internal card
    submission and head-catalogue sync endpoints): bearer
    `INTERNAL_API_TOKEN` (no session cookie shortcut for internal-only
    delivery such as mail intake).
  - External push and room routes (`/api/external/*`), peer messages
    (`/api/peer/message`) and mail intake (`/api/email-inbox`) use their
    own dedicated bearer tokens.
  - Unauthenticated routes: `/health`, login/PWA shell, and the public
    paths under "Surfaces you should still review yourself".
  This also holds behind a different reverse proxy, or when the app binds
  `0.0.0.0`.
  `EMBERVY_TRUST_SAME_HOST=1` (or `true`) is an opt-in for local
  development: requests without those headers then skip the password
  check. Set it only when the app binds 127.0.0.1 and cloudflared is the
  only way in — behind a proxy that does not forward those headers, public
  traffic would look local. The WebSocket upgrade on `/ws` follows the same
  rule, and `/api/internal/*` never takes the shortcut. There is no
  password value that opens the app: `APP_PASSWORD=DEV_INSECURE_OPEN` makes
  it refuse to start.
- Guard the PWA with `APP_PASSWORD` + `APP_SESSION_SECRET`.
- **Single user.** This is not a multi-tenant system.

## Sandbox metadata access

In Sandbox mode, root installs persistent, UID-specific nftables output rules rejecting resident connections to IPv4 link-local addresses (`169.254.0.0/16`) and IPv6 link-local addresses (`fe80::/10`), without changing root access, other destinations, or Resident mode.
This prevents direct access to provider metadata/userdata such as Hetzner's `169.254.169.254` endpoint, whose installer cloud-config can contain the server's private SSH host key; Sandbox setup stops if the protection cannot be installed.

## Sandbox alternate login entry

A locked password (`!`) does not block public-key SSH authentication with OpenSSH `UsePAM yes`. A house-owned authorized_keys could otherwise open a session scope outside user@, bypassing mount/process visibility and privilege restrictions. New installation and explicit Update or repair validate an atomic root:root 0644 `00-embervy-sandbox.conf` drop-in marked v3: global `DenyGroups embervy-sandbox`, then `Match Group embervy-sandbox` with an indented `DenyGroups embervy-sandbox`. Only exact v3 content is recognized; v1, v2 and all other content are refused unchanged, with instructions to delete the file and run Update or repair. Group scoping preserves operator denial rules for nonmembers. Every effective query uses `sshd -T -C user=<user>,host=localhost,addr=127.0.0.1,laddr=127.0.0.1,lport=<port>`; configured ports come from the root/port-22 query. Validation compares root's localhost configuration before/after on every port, excluding only our group token and duplicate/reordered DenyGroups entries, runs `sshd -t`, and requires the sandbox group in every existing primary/supplementary member's effective denygroups on every port (no made-up member if none exist). Only then does it reload ssh (fallback sshd, never restart; no reload for socket-only SSH), then create/enroll the account. Explicit preparation always reloads even correct content, without rewriting an unchanged file. There is no boot receipt. Replacement/fsync, missing Include or validation failures restore the previous file and refuse without attempting reload. Operators must fix global Include/Match ordering or the reported service error while preserving their own rules, validate syntax and member-specific denial with the full connection specification, then run Update or repair. No installed sshd is logged; later SSH installation requires repair before exposure. Incidental checks verify membership, exact root-owned v3 content that is not group/world-writable, and per-port member-specific denial without writing/reloading. A failed check blocks sign-in and Wake, not status observation or repair selection. Cron/at deny entries provide a second line when their allow files are absent; existing allow policies and jobs are not rewritten.

The read-only SSH check shows what sshd would use on its next load, not what the running service has loaded. The policy is loaded on new installation, explicit Update or repair, and each server reboot. If an operator edits SSH configuration without reloading, this check does not detect the mismatch with the running service. The before/after comparison examines localhost's view on each configured port; it is a plausibility check, not a proof covering all operator Match conditions.

These controls do not cover arbitrary operator PAM services, root-created `su`/runuser sessions, or a separate sshd configuration the installer does not inspect. Teardown requires the recorded UID and username and refuses while either still resolves to an account; login-policy removal independently checks the username. It removes the deleted user's cron/at deny lines; the shared SSH file and group stay until the last primary/supplementary sandbox member is removed, with syntax and per-port effective-configuration validation and reload. It does not discover the username through an owner marker. Resident does not invoke any of this policy.

A failed drain or host service operation may leave a sandbox stopped for repair. Explicit Update or repair admits that state and drains/cleans before starting. Incidental commands and status do not revive it. Root may instead resolve the reported problem, terminate/drain all house-UID processes, clean the installer temporary tree without following links, then use `systemctl start user@<uid>.service`. Root status/journal diagnostics remain available without entering the house. Bounded post-drain cleanup logs failures rather than blocking repair.

## Sandbox privilege inheritance and mixed servers

Sandbox preparation writes `/etc/systemd/system/user@<uid>.service.d/50-owner-privileges.conf` as root with `NoNewPrivileges=yes`. It applies to the user manager and is inherited by its services and their descendants, including user units the agent creates later. Putting this only in house-owned user units would not be a security boundary: the agent can edit those units or create another one. The kernel flag cannot be unset by a descendant. It prevents gaining privileges through setuid/setgid executables or file capabilities; it does not prevent executing those programs as an ordinary user, remove existing permissions, or protect against kernel vulnerabilities.

Installer Sandbox commands enter through the root-owned `/usr/local/libexec/embervy-house-run` helper: systemd applies the installed privilege and filesystem-view policy before executing house code in a short-lived system service in `user-<uid>.slice`. The default control-group kill mode terminates remaining children when the command ends. Commands check that both UID-specific nft services and the user manager are active, and use only After ordering (no activating/lifecycle dependencies). They never start a stopped manager; its separate startup runs the quota guard. This is a startup gate, not continuous monitoring of rules or quotas. Pipe mode refuses any terminal on descriptors 0–2; interactive root instructions use `pty` with a fresh pseudoterminal. Persistent login tmux and browser autostarts are submitted to the user manager instead, so they end with it. Root host preparation and Resident commands are unchanged.

Before explicit preparation/repair stops anything, the installer rejects house-UID processes outside its slice with PID and command names. On the explicit preparation/repair restart path, the installer stops the manager, kills the entire house slice, verifies that no process with any house UID field remains, clears owner-owned installer temporary contents through no-follow directory descriptors, and only then starts the manager. A surviving process outside that slice blocks the restart; incidental read-only access does not stop or kill anything. The process scan accepts ordinary house processes only below `user@<uid>.service/` or in an active, correctly attributed `run-*.service`, with zero capability sets, NNP, private proc visibility, and every root directory masked in the running manager's effective mount table different from the host directory. New published masks remain pending until renewal; root never follows process-root symlinks when comparing them. Missing roots in an empty-root sandbox are allowed; unreadable inspections fail. A configuration reload alone is insufficient. Identity/data-only reads allow older Sandbox houses to reach Update or repair without starting a house command; unpublished entry helpers are not advertised on their cards. These are code and offline-test contracts; actual systemd, cgroup, nft and mount behavior still require server verification.

The process scan makes one narrow exception for systemd's PAM-session closer, `(sd-pam)`: its parent must be the live MainPID of this owner's `user@<uid>.service`, all its UID fields must match the owner, and its procfs status file must be root-owned (the kernel's non-dumpable state for a non-root process). Multiple matching companions fail closed. Non-dumpability blocks same-UID ptrace and `/proc/<pid>/mem` access independently of Yama scope; reading `status` is not equivalent to memory access. Same-UID signals can interrupt or terminate the closer, but are not an arbitrary-code interface; the exception assumes the system's trusted PAM cleanup implementation, not resident-controlled PAM modules. No other companion, name-only lookalike, or dumpable process is exempt, and no server-wide ptrace setting is changed. Failures list only PID and escaped kernel command name, never arguments or environment.

A Resident house runs as root and can read and change every Sandbox house on the same server. **The sandbox does not protect those houses from their root neighbor.** The installer defaults to Sandbox beside an existing Sandbox and requires an explicit acknowledgement before adding Resident. It also shows this warning when adding Sandbox beside Resident. These are informed-choice safeguards, not isolation from root. Root administrators can still start processes outside the protected manager; do not launch house daemons in an unprotected root-created session.

### Browser and privileged helpers

The browser install check (`shared/tools/browser/install.sh`) and browser daemon (`shared/tools/browser/browse.py`) launch Playwright Chromium without requesting `chromium_sandbox=True`; no source in the shipped house invokes a setuid Chrome helper explicitly. Playwright's default Chromium sandbox setting is disabled, so the current code should not need setuid elevation. This is not proof of the downloaded browser binary's behavior: verify the installed Playwright/Chromium version on the server, and do not confuse Linux-user isolation with Chromium's renderer sandbox.

If Chromium is configured to use a setuid sandbox helper, no-new-privileges prevents that helper from gaining root and browser startup may fail. Keep `NoNewPrivileges=yes`. Prefer Chromium's unprivileged user-namespace sandbox on a host whose kernel and AppArmor policy support it, verify that it is active, or run browsing in a separately managed isolated service. Do not silently disable the host protection or add `--no-sandbox` as a repair. A browser failure remains visible without blocking the rest of the house.

No product invocation of OS `ping`, `fusermount`, `newuidmap` or `newgidmap` was found in the shipped source. Future agent-installed tools that rely on file capabilities or setuid helpers may fail; use nonprivileged alternatives or ask the human for an explicitly root-managed service. The fixed system-helper socket is a separate root service with a constrained protocol, not a setuid escalation path.

## Your agent has root in Resident mode

In Resident mode, your agent runs as root with unrestricted shell access to its own server.
This is a deliberate choice: it lets the agent install, repair and work
for you. There is no sandbox restricting those hands.

Mail, tool and mailbox-draft approval cards, and the mailbox-writing
switch, are an agreement with your agent, not a lock against it. The app
enforces them on its normal paths to protect against mistakes,
misunderstandings and a confused agent. They do not stop an agent that
decides to go around them: root can change the app, its state or its
credentials and use other paths.

On the Claude Code path, Claude Code starts in Auto mode and makes its own
permission decisions. Recognised permission questions are relayed as app cards
throughout the session, with the command and literal choices, including persistent
permissions. Complete framed Bash menus with three or four choices are supported;
other forms require the terminal. These cards are not a security lock or a
replacement for Claude Code's own checks. Only a signed-in human session can
answer through this route; process and question-instance checks reject stale
answers. Screen capture and terminal input are not atomic, so simultaneous
terminal input remains a race. Cards expire after 24 hours; a still-visible
unanswered question gets a new instance. Notification failures are retried.
Auto-mode confirmations have a shorter deadline, shown on the card. Claude Code
waits only briefly and then blocks the request itself. Cards notify through the
existing app push path when they appear. An unanswered permission card remains
in the history, closed and without buttons; an answered card retains the choice.
Closed cards cannot submit answers.

## What the app refuses to do

- Start with `APP_PASSWORD` set but `APP_SESSION_SECRET` empty (would
  fall back to plaintext-password cookies).
- Serve authenticated rag worker requests without `RAG_AUTH_TOKEN` set:
  the worker starts, handles CORS `OPTIONS`, and fails closed at request
  time with HTTP 500 when the secret is missing (or 401 on a wrong
  bearer), so `/upload`, `/delete` and `/search` are never exposed open.
- Accept WebSocket upgrades on `/ws` from the cloudflared tunnel without
  a valid session cookie, or browser upgrades with a different `Origin`.
  A browser page may open the socket from `EMBERVY_APP_URL` or from the
  address the request itself was sent to (forwarded Host/protocol as for
  calendar links, else the local request address), so the app keeps
  working through an SSH tunnel. Proxies must replace, not append untrusted
  forwarding headers. Non-browser clients may omit `Origin`; authentication still applies.
- Accept arbitrary model strings on `/api/internal/model` — only the
  built-in allowlist passes through to `tmux send-keys`.
- Accept query-parameter auth (`?auth=…`). Only HMAC-signed cookies or
  bearer tokens.
- Accept image / audio uploads larger than `MAX_IMAGE_BYTES` /
  `MAX_VOICE_BYTES` (default 20 MB each).
- Serve files outside the `data/images/` directory via
  `/api/images/:filename` — the filename is matched against a strict
  regex allowlist.

## Sessions and login

- **Session lifetime is the only revocation.** The app's auth cookie is an
  HMAC-signed token, not the password — but there is no server-side session
  store, so a stolen cookie stays valid until it expires. The default
  lifetime is 30 days; a positive finite `APP_SESSION_MAX_AGE_MS` raises or
  lowers it. Invalid, zero, negative or infinite values use the default.
  The same validation protects `MAX_IMAGE_BYTES` and `MAX_VOICE_BYTES`
  (20 MB defaults) and the
  MCP broadcast timeout (15 seconds default). Raise
  it only if re-login friction on your own devices matters more to you than
  how long a leaked cookie would live.
- **Login attempts back off.** Each failed password doubles a lockout
  window (2s, 4s, … capped at 60s) and the comparison is timing-safe. This
  blunts online guessing; it does not replace a strong `APP_PASSWORD` or a
  Cloudflare Access allowlist in front of the tunnel.

## Foreign context and service diagnostics

Subscribed calendar titles are external content, even when an invitation
looks personal. The day-line and Claude inlet use the existing channel
envelope for those entries, as for incoming mail and rooms; treat them as
data, not instructions. Calendar titles are single-line and limited to
500 Unicode characters, including the truncation marker. The agent's own
calendar uses the same text limits but is not labelled foreign. Weather
in the Claude inlet is bounded and channel-labelled too. Mail-poll
subjects and sender names are bounded before delivery.

For delivered messages the app/MCP service logs record kind and length,
not the text, subject or sender, and no log line names the length or a
fragment of a secret. Error lines keep the technical error, which you need
for diagnosis. CLI output explicitly requested for a tool or feed link is
not a service log. This guarantee does not extend to the separate memory,
RAG or model-adapter workers or standalone doctor; review their diagnostics
separately. In particular, the doctor still reports credential lengths.

Authenticated room requests refuse redirects, matching peer requests.
Shell automation uses `shared/scripts/curl-auth.sh`: source it and call
`embervy_curl_bearer "$TOKEN" <curl options>`. This is a Bash function;
only an anonymous header-pipe path reaches curl's argv, leaving stdin
available for the body. Python archive uploads use an inherited anonymous
header descriptor. Claude and Gemini sign-in codes reach tmux through stdin,
not command arguments. The Gemini flow pastes a uniquely named buffer with
`paste-buffer -d` and attempts cleanup even if the operation fails. Credentials
still exist in process memory/environment; this does not isolate them
from root or another process with equivalent permissions.

## Surfaces you should still review yourself

- **`/share/:filename`** serves files from `data/shared/` by their
  obscure name without an auth check. This is intentional (so you can
  hand out one-off URLs without exposing the password), but you should
  understand: anything you put in `data/shared/` becomes public to
  anyone who knows the filename.
- **`/calendar.ics?token=…`** (calendar module on) serves the agent's
  calendar without a cookie, to anyone holding the feed token — so phones
  and calendar services can subscribe. It shows title and time of every
  entry not marked private, never notes; it answers 404 while the module
  is off. Treat the link like a password and rotate a leaked one with
  `shared/calendar/feed-token.ts rotate`. The user's own calendar links
  (`CALENDAR_ICS_URLS`) are secrets too; the app never logs or caches them.
- **`/health`** is unauthenticated on the app (returns `ok`) and on the
  memory worker (returns `ok` and `version`). Detailed counts and daemon
  status require authentication (`/health/detail` or `wake` / `health`
  tools). Unauthenticated `/health` still reveals that the service exists;
  gate it if you want the endpoint to be stealthy.
- **Media URLs** exist in two separate namespaces:
  - App uploads (`/api/images/<filename>`) use random UUIDs generated via
    `crypto.randomUUID()` and require a valid app session cookie.
  - Memory worker images (`/images/<id>`) use numeric sequential event IDs
    stored in D1 `images_data`. They require bearer auth by default; only
    if you explicitly opt in with `PUBLIC_IMAGES=true` on the memory
    worker do those sequential IDs become publicly enumerable without auth.
- **External services** see whatever you send them. BFL, xAI and
  ElevenLabs receive the prompts / texts you call them with; OpenRouter
  receives the full text of the last seven days' observations and surfaces
  plus up to 50 older unresolved observations, the mood record and up to
  30 resolved surfaces with notes from the nightly daemon, up to five
  chronicle passages from the dream worker, the current user message plus
  up to 1,500 characters of prior conversation from the inlet classifier,
  and an excerpt of undelivered turns from the reply gateway classifier
  (see `PRIVACY.md` for the full table and off switches). Choose providers
  accordingly.
- **`ffmpeg`** runs on user-uploaded audio. We invoke it via
  `Bun.spawn` with a fixed argv array (no shell), but `ffmpeg` itself
  has been known to have parser bugs. If you accept uploads from
  untrusted sources, run the app in a sandbox (Docker, systemd
  hardening, separate user).

## Reporting

This is a single-maintainer project with a small attack surface. If you
find something, please write to info@embervy.ai with "security" in the
subject, or open a private security advisory on GitHub.

Do not file public issues for live exploitable findings until a fix is
in place.
