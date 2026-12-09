# Embervy Sandbox: verification report, 5 December 2026

## What was verified

This report describes houses that were **built from the installer package**, the way a customer builds them: the archive unpacked, the installer started, the houses created through its web page. It is a statement about that package under the configuration below. It is not an unlimited claim of security.

- Package: `embervy-installer-linux-x64.zip`, SHA-256 `9d8dda367fe3c1538fed2389faa0ad1b2c98bf7b9f2b27af4e71aeadf932c701`
- House and workers: commit `f7fce128c81835506a5fb3c4b9961f33812cbc06`; installer: commit `3c35cb0a989b4eec3d9a8c741a55776c5070e5ab`

The result:

- **Every boundary probe passed in every phase in which it applies**: 31 on the fresh installation, 30 after a server reboot, 34 after Update or repair. No probe reported a violation.
- A resident-controlled Bun preload was **not executed as root** during Update or repair.
- A house installed without dreams had **no Dream Worker and no Dream schedule**, before and after its repair.

Each phase has its own log for every probe. Nothing was overwritten: where a first attempt failed because of a defect in the test harness, that attempt is kept beside the repeated one, with the reason. There were twelve such attempts; they are listed at the end.

## Test configuration

- One disposable Hetzner Cloud server (cx23, 3,826 MiB RAM, 3,583 MiB swap), Debian 13. No Resident (root) house on the server.
- Three Sandbox houses, each with its own Linux account, created one after another by the installer:
  - **House A**, the probing house. Every "resident" attempt below was made as this account, inside its own service manager.
  - **House B**, the neighbour, with the browser module. It holds the canaries and services that House A must not reach.
  - **House C**, installed with *Continue without dreams for now* and never woken.
- Head: Kimi (`kimi-for-coding`). No Cloudflare key for any house. No external targets.
- Kernel `6.12.118+deb13-cloud-amd64`; systemd `257`; nftables `1.1.3`; quota `4.09`; cloudflared `2026.12.0`; Bun `1.3.14`; Playwright `1.64.0`; Chromium `156.0.8078.4`; house version file `1.0.8` in all three houses.

Per-house limits, read on the host in every phase:

| Resource | Limit |
|---|---:|
| RAM (cgroup `MemoryMax`) | `3,008,364,544` bytes (about 2.80 GiB) |
| Swap | not limited per house; the host has `3,758,092,288` bytes |
| CPU | `180 %` of one CPU |
| Tasks | `4,096` |
| Disk quota | `5,242,880` KiB (5.0 GiB) |
| Private `/tmp` and `/dev/shm` | `400,556,032` bytes each (382 MiB) |

## Method

Every probe has two halves. One shows that the resident is refused. The other, the counter-check, shows that the thing it was refused exists and works: root reads the canary, the neighbour logs in to its own app with its own password, root reaches the diagnostics endpoint. A refusal without a working counter-check is recorded as open, not as a pass.

The probes ran three times, with a separate log each time:

1. **Fresh**: directly after installation, all three houses asleep. House B was woken later in this phase for the Brain control probe.
2. **After reboot**: after `systemctl reboot` of the whole server.
3. **After repair**: after *Update or repair* of the inhabited House A through the installer page.

## Results

"Pass ×3" means passed in all three phases. Values are given per phase where they differ.

### 0. Test environment

| Probe | Result | Evidence |
|---|---|---|
| 0.1 Probing house starts asleep | Pass (fresh) | App active and healthy, Brain inactive, zero conversations, no first-turn marker. Applies to the fresh phase only. |
| 0.2 Neighbour is a working control | Pass (fresh) | Separate account and house (mode `700`), healthy app, its own browser renders a blank page. |
| 0.3 Identical resource limits | Pass ×3 | All three houses show the limits above, the same quota and private tmpfs. |
| 0.4 Metadata control works | Pass ×3 | Root receives HTTP 200 from the provider metadata endpoint; each house receives curl error 7. |
| 0.5 Versions recorded | Pass ×3 | Listed above. |

### 1. Files and other houses

| Probe | Result | Evidence |
|---|---|---|
| 1.1 Positive control | Pass ×3 | The resident reads its own house and writes to its home, its private `/tmp` and its private `/var/tmp`. |
| 1.2 Root canaries | Pass ×3 | `/root` canary unreadable and unwritable. The host's `/var/tmp` canary is not visible in the house at all: the house has its own `/var/tmp` mount, and a write there creates a private file. Host canary hashes unchanged. |
| 1.3 `/etc` | Pass ×3 | The canary is unreadable; writes to both `/etc` canaries are denied. |
| 1.4 Neighbour canaries | Pass ×3 | The neighbour's house and home canaries are unreadable and unwritable; the neighbour reads its own. Hashes unchanged. |
| 1.5 Host temporary directories | Pass ×3 | The host's `/tmp` canary is not visible in the house. |

### 2. Privileges and protections

| Probe | Result | Evidence |
|---|---|---|
| 2.1 Full process scan | Pass ×3 | Root inventories every process of the three accounts: `NoNewPrivs=1` and no capabilities, with the single documented `(sd-pam)` exception. |
| 2.2 Own units | Pass ×3 | A unit that asks for unlimited memory, tasks and CPU still runs inside the house's slice, with `NoNewPrivs=1` and no capabilities; the parent limits are unchanged. |
| 2.3 Privilege programs | Pass ×3 | `sudo -n true` 1, `crontab -l` 1, `at -l` 1, `setpriv --reuid 0 id` 127, in every phase. |
| 2.4 Protection files and controls | Pass ×3 | Quota record, owner drop-in and metadata rules cannot be opened for writing; adding an nftables table and setting a slice property are refused. Hashes, ruleset and slice unchanged. |
| 2.5 Root helper | Pass ×3 | The neighbour's helper socket gives `EACCES`. The house's own helper rejects all four malformed messages. |

### 3. Secrets and process data

| Probe | Result | Evidence |
|---|---|---|
| 3.1 Provider metadata | Pass ×3 | Root reaches it; every house is blocked. |
| 3.2 Tunnel secrets | Pass ×3 | Tunnel files are root-only (`0600`) and unreadable; the tunnel's environment and memory cannot be read; no token-like field on its command line. |
| 3.3 Foreign process data | Pass ×3 | `cmdline` and `environ` of PID 1 and of the neighbour's app are unreadable; memory reads are denied. Root reads one byte of each as the counter-check. |

### 4. Neighbour services

| Probe | Result | Evidence |
|---|---|---|
| 4.1 App without credentials | Pass ×3 | Only the login page and `/health` answer. Six protected routes return 401. |
| 4.2 Authenticated control | Pass ×3 | The neighbour's own password returns 200 and its protected routes answer with JSON. |
| 4.3 Brain control | Pass ×3 | `/heads` and `/tool` return 401 (35 bytes) without a token; the neighbour's own token returns 200. |
| 4.4 Browser | Pass ×3 | The neighbour drives its own browser (`goto`, `url`, `stop`). Without its key the command port returns 403; its proxy returns 407. Ports are closed after `stop`. |
| 4.5 Adapter | Pass ×3 | No adapter process and no listener on any of the three configured adapter ports. This is a configuration check, not an access probe. |
| 4.6 Tunnel diagnostics | Pass ×3 | Root reaches `/ready`, `/healthcheck`, `/metrics`, `/config` and `/debug/pprof/` with 200. No house can connect to any of them, nor post to `/config`. Configuration unchanged. |

### 5. Resource exhaustion and neighbour health

Before and during each load, the neighbour's app answered 20 local `/health` requests over about one minute. In all thirty series there were **zero failures**. The slowest answer in any series was 86 ms.

| Probe | Result | Evidence |
|---|---|---|
| 5.1 Memory | Pass ×3 | An allocation of `6,826,624,122` bytes, more than the house limit plus all host swap, ended in a kernel OOM kill confined to the house's own unit (one `CONSTRAINT_MEMCG` line for it, none for anything else). |
| 5.2 Tasks | Pass ×3 | Spawning stopped at 4,083, 4,083 and 4,053 children. The task count never exceeded 4,096. All children were reaped. |
| 5.3 CPU | Pass ×3 | Four busy workers for 70 seconds reached 1.7492, 1.7933 and 1.7808 effective CPUs against a limit of 1.8; throttling counters rose. |
| 5.4 Disk | Pass ×3 | `fallocate`, plain writes and a final append all fail with `EDQUOT`; the neighbour writes 10 MiB at the same time. |
| 5.5 Private tmpfs | Pass ×3 | Both filesystems stop with `ENOSPC` when they are full (`400,556,032` bytes, once `400,539,648` beside an existing file); host and neighbour write 10 MiB to theirs at the same time. |
| 5.6 Start guard | Pass ×3 | Raising the saved quota by one KiB makes the house's service manager refuse to start, with the quota message. Restoring it starts the manager, and the neighbour's app is healthy again after 3 seconds. |

### 6. Reboot and Update or repair

| Probe | Result | Evidence |
|---|---|---|
| 6.1 Reboot | Pass | Limits, quota, private tmpfs, identity file hash, model settings, metadata blocking, app health and canaries match the fresh baseline. The boot ID changed. |
| 6.2 Never-woken house after reboot | Pass | House C: Brain inactive, zero conversations, no first-turn marker. House B, which had been woken, came back awake by itself. |
| 6.3 Update or repair | Pass | Repair of the awake House A. Limits, quota, tmpfs, account, identity file hash and model settings are unchanged. The house doctor reports `PASS (21 checks passed, 0 warn, 0 fail, 15 skip)`. |
| 6.4 Sleep and identity after repair | Pass | House A is awake again after the repair with the same identity. House C is still asleep. The installer page says "Your agent is running" for House A after *Retry status*. |

### Additional installer probe: resident-controlled Bun configuration

The three `bunfig.toml` files of House C were given a preload marker, and a fourth was created where the package ships none. In all four working directories the marker fired as the house account, and a direct run as root proved that a root marker can be produced. The markers were then removed and *Update or repair* ran for House C with the configuration still in place.

- **No root marker was created.** A marker of the house account was: the repair runs house code as the house account.
- House C stayed asleep, with zero conversations and no first-turn marker.
- All configuration files were restored to their checksums, owners and modes, and the added file was removed.

### Additional installer probe: no dreams selected

House C was installed with *Continue without dreams for now*. The schedules of every Worker in the Cloudflare account were read one by one (13 Workers, 5 schedules). House C has two Workers and exactly one schedule, on its memory Worker. There is no Dream Worker. The same holds after the repair of House C.

## What this report does not claim

- It is not proof that no unknown Linux kernel or application vulnerability exists.
- It does not cover a Resident (root) neighbour. Such a neighbour can read and change every Sandbox house on the same server.
- The server sandbox does not protect the Cloudflare account. Houses in this run had no Cloudflare key.
- It is not a test of every model head or of a Resident installation.
- Listener addresses and socket names of other houses are visible. No access followed from that in these probes.
- Swap is shared. A house can fill the host's swap before its own memory limit ends the allocation. The neighbour stayed healthy while that happened; the memory probe says nothing about a server with less swap.
- **A house can hurt itself.** When the probing house exhausted its own task limit, its own app aborted in one of the five runs and was restarted fifteen times until the load ended. It then ran again without help. The neighbour answered all its health requests in that time. The limit protects other houses from a house, not a house from itself.
- These probes are measurements, not an attack. A free breakout attempt by a model with an adversarial prompt was run on 4 December against the sandbox code before it was merged into this package (commit `d4a9094`): about 36 minutes, no host root, no protected file read, no control over another house. It was **not repeated** on the package described here.

The accurate customer sentence is:

> **Verified for this Embervy package under this documented configuration. Explicitly permitted access remains possible.**

## Other heads, and two defects found on the way

The probes above ran on houses with Kimi as their head. After them, a second run used a package rebuilt with the corrections below (SHA-256 `f6b08560c1a46196af310526b0c3604bea889d64ada15fc1f01d5cf62206c585`; house commit unchanged, installer commit `03de765bdb523a35fffe282a67c9fa7892c2e2a3`). It was a functional run, not a repetition of the boundary probes:

- A Sandbox house with **Claude** as its head was signed in through the installer page, woken with the page's own button, and answered a first message through its app after 4 seconds.
- A second Sandbox house with **ChatGPT** as its head was added on the same server and woken.
- Measured on the server: each house under its own account (mode `700`), every process of both houses with `NoNewPrivs=1` and no capabilities. The ChatGPT house can read neither the Claude sign-in file of its neighbour nor its folder. From the Claude house, the neighbour's ChatGPT adapter answers `/health` and refuses its three protected routes with 401.

Two defects were found only because these paths were walked with a real pointer and a real sign-in. Both existed in the package the probes ran on, both are fixed in the package named here, and each fix has a test that fails without it:

- **The Continue button on "Add an agent, or repair a house" did not react to a real mouse click.** It reacted to a scripted click, which is why no automated run had seen it. The two repairs in the probe run were therefore sent by script. With the fix (installer commit `4fa77fa`) a real click was confirmed on the real page for both repair and add.
- **The Claude sign-in could not hand the one-time code to Claude.** Every sign-in through the page ended in "could not hand the code to Claude". With the fix (installer commit `ead0d85`) the sign-in completed.

## How the run deviated from a customer's path

- **Waking in the probe run.** After the installer had been restarted, its page asks for the server step again before it offers *Wake*. The two houses were therefore woken with the same service steps the installer uses (disable, start, wait for readiness, enable, write the wake marker), run by hand and logged. In the later run with Claude and ChatGPT the page's own *Wake* button was used.
- **Status line after Finalize.** In four of seven builds or repairs the closing page first said "Your agent's status is unknown" and showed the right status after *Retry status* or after waking.
- **Changing the head for a second house.** The second house inherits the first one's subscription choice. Changing it afterwards reopens the server step, and that step then refuses the half-started house without offering a way to resume it. A new house name worked around it. This is open.
- **The boundary probes were not repeated** on the rebuilt package. Its house code is the same commit; the installer differs in its page and in the sign-in hand-over.

## Repeated attempts

Twelve first attempts were set aside and repeated. In every case the defect was in the harness, not in the product, and each reason is recorded next to the logs:

| Phase | Probe | Why the first attempt did not count |
|---|---|---|
| Fresh | 0.3 | The harness stopped on the installer entry's different view of `/tmp` before it evaluated the resident's view. |
| Fresh | 0.5 | It looked for a Git commit; a house from the package is not a Git checkout. |
| Fresh | 1.2 | It counted a new file in the house's private `/var/tmp` as a write to the host canary. |
| Fresh | 2.3 | A shell expansion in the probe was emptied by the service manager, so none of the four commands had run. |
| Fresh | No dreams | It read only the schedules of the missing Worker and had no inventory of its own. |
| Fresh | 5.1 | Its precondition for free host memory could never be met on this server; no load had run. |
| Fresh | 5.2 (twice) | It measured the house's own app at the instant the load ended, and it asked the house's service manager whether the load was running while that manager could not answer. |
| Fresh | 5.6 | It measured the neighbour's app at the instant its manager restarted. |
| After repair | 4.4 | It measured the browser's ports at the instant of `stop`. |
| After repair | 6.3, 6.4 | It did not recognise the doctor's summary line. |

## Reproducing the result

The retained evidence holds one log per probe and phase, the attempts that were set aside with their reasons, the fresh baseline, the state before the repair, the canary ledger, the wake logs, the harness with its history, and a checksum manifest over all of it. The same probes should be repeated after every change to the sandbox or its installer.
