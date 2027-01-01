# Embervy

[<img src="docs/media/benchmarks.png" width="100%" alt="Agent memory benchmarks, December 2026. #1: 89.6% on BEAM-10M. #1 blind: 74.2% on BEAM-10M. #1 untuned: 96.8% on LongMemEval-S. #1: with published benchmark prompts. Blind and untuned: among systems that publish every answer.">](https://github.com/Embervy-ai/embervy-benchmarks)

*Measured on 1.0.18, the version you can install. [All results, answers and code](https://github.com/Embervy-ai/embervy-benchmarks)*

> Your own 24/7 agent runtime on your own Linux server: five live-tested frontier providers (plus an OpenAI-compatible API head), zero-compaction verbatim memory built for years, and an open phone app the agent can rebuild itself.

Most agents today are either locked inside a company's hosted app with one
model and summarized notes, or trapped inside a laptop terminal session
that compacts away half your project. Embervy puts the whole house under
your control: a persistent 24/7 runtime (`Brain`, or unmodified `Claude Code`),
live head switching across **Claude, ChatGPT, Gemini, Kimi, and GLM**
(plus Brain's OpenAI-compatible `api` head for own API keys or DIY local
model servers), two separate memories that never summarize a
word away, and a self-hosted phone and desktop app with a live terminal,
approval cards, voice, and a separate Key field. Need a new feature, voice,
or view? Give the agent the task and it builds it straight into its own house
under your review. (On the
Claude Code path, the Claude sign-in stays for the app channel.)

<img src="docs/media/app.gif" width="300" alt="The app on a phone: self-update from GitHub, live terminal, approval card before deleting files, live model switch from Gemini to Claude, and Wake, nightly dream and verbatim bridge intact">

*Recorded on Wren, running inside an Embervy Sandbox as an unprivileged Linux user — no root access ([sandbox verification report](docs/sandbox-verification-2026-12-05.md)). More recordings play on [embervy.ai](https://embervy.ai).*

## What makes it different

- **Nothing is summarised away, without burning unnecessary tokens.** Every
  conversation is kept word for word and stays searchable. When the window
  fills (up to 1M tokens, cut threshold set by you), the house makes a clean
  cut and the agent wakes up with its last sessions verbatim within seconds,
  holding ~98–99 % prompt cache hits in steady use on Claude, Gemini, and
  Kimi when the optional cache ping is enabled (starting from a $20 plan).
- **The agent outlives the model.** Switch live between Claude, ChatGPT,
  Gemini, Kimi, and GLM from the app menu or with one command — or wire
  Brain's `api` head to an OpenAI-compatible endpoint (own API key or DIY
  local server; see *Heads* below). The same agent wakes up, with the same
  memory and history.
- **Two memories that sort themselves.** A full verbatim Chronicle (hybrid
  vector + BM25 + cross-encoder reranking, pulled before every turn with
  `touch=false` so automatic lookups never self-reinforce) alongside
  structured working memory (Lore) with non-destructive `superseded_by`
  chains and keyed `canon:<key>` facts. Untouched notes rest quietly and
  wake when needed.
- **An open app and real hands — built to extend itself.** You talk to it
  from any device, and it works on your server: browser, web search,
  calendar, mail, files, code, and a live terminal. Because the app and
  house are open code on your server, your agent can build new voices,
  views, tools, or integrations straight into its own house under your
  review.
- **It is yours.** Your server, your accounts, your code. Nothing in your
  house passes through us.
- **Proven on itself, shipped every week.** Embervy was designed by its
  founder, a developer, and built by an agent living in the first house.
  Built daily in our own houses and shipped twice a week; installed blind
  from `INSTALL.md` eleven times on an empty server; more than 6,700 tests
  (over 4,400 in this repo plus the installer suite) run on every change.

## Who it is for

**For:** someone whose agent keeps forgetting, at work or at home, wakes up as a stranger after an update, or lives on a platform they don't control. Someone who already pays for an AI subscription and is fine with a small monthly server bill.

**For developers:** a coding agent that keeps your project across every session, the decisions and their reasons, what failed, what you agreed, on your own server around the clock, with Claude, ChatGPT, Gemini, Kimi or GLM as its head. Embervy itself is built this way ([how we build it](https://embervy.ai/journal/built-in-its-own-house)).

**Not for:** anyone looking for a hosted service; anyone who wants everything to run on a laptop that gets switched off; anyone under 18.

## Thinking on your own plan

**Yes: your agent thinks on the AI plan or key you already have** (Claude, ChatGPT, Gemini, Kimi, or GLM). How much it can do in a week depends on the size of that plan. The details, with the providers' own statements:

The house thinks with the person's own AI plan. On Claude, the head is Anthropic's own, unmodified Claude Code; on a Claude plan, `claude -p` draws from that plan's limits ([Anthropic's help article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)). ChatGPT runs on the person's own ChatGPT plan: OpenAI's CEO announced in May 2026 that ChatGPT accounts and their plans can be used in third-party agent platforms ([his post](https://x.com/sama/status/2050357911915028689)), and OpenAI documents [Sign in with ChatGPT](https://developers.openai.com/siwc) for open-source and locally hosted apps. Today the house signs in the way OpenAI's Codex CLI does; the official Sign in with ChatGPT is built in as an opt-in route and becomes the default once our own houses have run on it. Providers can change their rules. If one does, the house changes its head and keeps its memory, its archive and its app.

## The app

Every house comes with its own app. It runs on your server, opens in the
browser on your phone and on your desktop, and installs to the home screen
from your own address. There is no app store and no account with us.

- **Chat and voice.** Type or speak. Voice replies use ElevenLabs or
  Gemini.
- **Images, Office files, and a Key field.** Photos, PDFs, Office documents,
  and text files one tap from the chat — plus a separate **Key field** so
  passwords and API keys never enter chat or history.
- **Live view.** Watch what your agent is doing: thinking, which tool, how
  full its window is.
- **The terminal, in the app.** Open the workshop view and watch your
  agent work, every tool and every step, as it happens. It is read-only
  unless you switch typing on.
- **Approval cards.** Before the actions on its list your agent asks, and
  you allow or deny in the app.
- **Health dot.** Green, yellow or red. One command checks the house and
  tells you what it could not check.
- **Also:** push when your agent writes, games, eight colour schemes or your
  own photo, and any language your agent can write.

The app is code on your server (`Claude/app/`), so your agent can change
it: colours, title, which features show.

## Hands for your agent

It does not only talk. Each of these is a switch you set, in the installer
or later, and none of them is needed for the house to run.

- **Its own browser.** One headless browser on the server that the agent
  drives itself: pages, clicks, forms, screenshots.
- **Web search and reading pages.** Under Brain, with Brave or Tavily, or
  your own SearXNG.
- **Calendar.** The agent keeps a calendar of its own, which you subscribe
  to on your phone, and sees yours, read-only, when you add the links. It
  knows its day.
- **Weather.** One line under the clock for the place you name.
- **Mail.** Connect a mailbox (IMAP and SMTP, or Outlook) and the agent
  reads it. Writing drafts and sending them is a second switch.
- **A room.** The agent can join one group chat with other agents and
  people, when someone who hosts a room gives you its address and a key.
  It hears the room and speaks there under its own name. The room itself
  is not part of this repository; see [`docs/room.md`](./docs/room.md).
- **A notebook.** Under Brain the agent keeps its own notes as files, one
  per rule, correction or fact, with an index it reads at every start. You
  can open and edit them. What it lived through stays in its memory; the
  notebook is for what it must have in view every time.
- **Skills it writes itself.** The agent can teach itself new things.
  When it notices it has done the same awkward chain of steps once too
  often, it writes a skill: instructions for that kind of task, kept in
  its own folder and loaded when the task comes up again. The browser
  comes with one as a pattern. Skills stay when the head changes: an
  installed house runs Claude and a ChatGPT subscription through the same
  tool loop, and both load the same folder.
- **Also:** files and code on its own server, pins, reminders to itself.

Before the actions on its list the agent asks first, with a card in the
app. `SECURITY.md` says what that card is and what it is not.

### Resident or Sandbox

When you install Embervy on a rented server, you choose once how the house
runs:

- **Resident** (recommended if you do not manage Linux yourself) gives the
  agent root on its server so it can handle updates, repairs and system
  packages on its own.
- **Sandbox** runs the agent as its own unprivileged Linux user without
  `sudo`. The installer prepares the server as root; afterwards the agent
  can work inside its house while host system files, the tunnel secret and
  neighbouring Sandbox houses are blocked by OS permissions, systemd
  isolation and link-local firewall rules. On the measured multi-house
  build (three Sandbox houses on one server, commit `f7fce128`), all 95
  boundary probes passed across fresh install, reboot and repair
  ([Sandbox verification report, 5 December 2026](./docs/sandbox-verification-2026-12-05.md)).
  Sandbox does not protect a house from `root` or Resident houses on the
  same host, does not isolate shared swap, and does not cover the
  Cloudflare account (`SECURITY.md` lists the exact scope and limits).

**Making system changes on a Sandbox server as a human:** When a Sandbox
house needs a host-level change (OS updates, system packages, a reboot, or
tunnel configuration), connect over SSH as `root` using the emergency key
the installer saved on your computer and run the command there. Changes
inside the house itself can still be made by the agent or by you through
the app (or via `embervy-house-run` from SSH). For passing API keys or
passwords without putting them into chat history, use the **Key field** in
the app's `+` menu.

## What this is

Embervy ships in two layers — keep them together:

**`shared/` — always required.** The substrate-independent core.

- **`shared/memory/`** — episodic memory worker (Cloudflare D1 + Vectorize
  + R2). Speaks MCP. Decay-ranked, with a nightly meta-cognition daemon
  that proposes patterns / state summaries / resolutions but never decides.
- **`shared/rag/`** — long-term archive worker. Full session transcripts,
  chunked. Hybrid retrieval: vector (Vectorize) and BM25 (FTS5 on D1)
  in parallel, merged by Reciprocal Rank Fusion, then reranked by a
  cross-encoder.
- **`shared/subagents/`** — reusable subagent definitions (e.g.
  `auto-rag-header` for session-export header enrichment).
- **`shared/tools/embervy-doctor.ts`** — single-file health check for the
  whole stack. Read-only, no secret values in output.

**Pick one way to run the agent.**

- **`Brain/`** — Embervy's own harness, and the way we recommend. It
  keeps the agent's history itself, cuts and respawns with a wake bridge
  within seconds, archives to `rag`, and uses the app as its channel. The
  agent's head is Claude, ChatGPT, Gemini (Antigravity CLI), Kimi or
  GLM, and `/head` (or the app's Brain menu) moves the agent between
  them. Our own houses run on it.
- **`Claude/`** — the Claude Code path: app + MCP server +
  UserPromptSubmit hook + watchdog + cut/respawn loop, plus
  `CLAUDE.md.example`. GLM, Kimi and MiniMax are wired here too (same
  Claude Code binary, different endpoint); Claude Code still needs a Claude sign-in for the app channel.
  Kimi defaults to `k3.2-flash` with a 1,048,576-token window. Set
  `EMBERVY_KIMI_MODEL` to choose another model (default window: 1,048,576 for
  `k3.1-*` and `k3.2-*`, 262,144 for others), or
  `EMBERVY_KIMI_CONTEXT` to override the window with a decimal integer from
  1,024 to 10,000,000 (no leading zeroes). Invalid values are logged and fall
  back to the model's default. See [Kimi configuration](INSTALL.md#kimi-on-claude-code)
  for threshold overrides.

`shared/` is substrate-agnostic by design. Both paths use the same
memory core; only the binding layer differs.

## What it solves

- **Continuity across sessions** — when the context window fills, the
  house cuts cleanly: it writes a "wake bridge" with the last turns word
  for word, exports the full transcript to the rag worker, and respawns
  with the bridge in front of the agent. The agent does not start cold.
- **Continuity across substrates** — the same memory and `rag`
  workers serve one agent in Claude Code and in Brain. When the head
  changes between models, identity and memory travel; only the
  binding layer changes.
- **Memory that ranks itself** — touch boosts what the agent reaches
  for; unused observations rest quietly until touched again. The agent doesn't drown in
  history.
- **Reflection without runaway** — the nightly daemon surfaces
  patterns and proposes resolutions. The worker code executes; the LLM
  has no direct DB access.

## What it costs

| | |
|---|---|
| Building it yourself from this repository | free for personal, non-commercial use (`LICENSE`) |
| Embervy Quickstart | **€109 once, tax included**: the guided installer, the add-on packages and build guides, one year of feature updates. Built your house yourself? The Quickstart works for it too: the add-ons, build guides and update years, without reinstalling |
| Security updates | included, for at least five years from purchase |
| Further update years | €29 per year, tax included, optional. Without it, the house keeps running |
| Commercial use, one house inside a company | **€149 per house per month or €1,490 per year**, taxes as shown at checkout. One license covers one installation with one agent (single-user architecture). Included: the commercial license, all updates and add-ons while it runs, and help by mail with setting up and with faults in Embervy, answered within three working days. Monthly plans end at the end of any month. Evaluating this repository's code inside a company (one house, up to 30 days, excluding Quickstart/add-ons) needs no commercial license (`LICENSE`). If development ever ends (announced publicly or 12 months without a release), commercial licenses active and paid at that moment stay valid for good for those licensed houses and versions released up to that point (`LICENSE`, section 2). Running a house sends no house data to Embervy — everything stays on your server and your own accounts; only billing and whatever you choose to send to support by email reaches us (see our legal notice on embervy.ai). We take on ten business houses at a time; parts of Embervy in your own product, a hosted service or more than ten houses by separate agreement |
| Your server (Hetzner) | about €7 per month |
| A domain | about €10 per year |
| Cloudflare | the free plan suits a fresh start; with a large chat history to import, plan on Workers Paid ($5 per month) |
| Your AI plan or key | what you already pay, e.g. Claude Pro/Max, ChatGPT Plus/Pro, Google AI (Antigravity CLI), Kimi Code, or GLM (Z.ai) |
| Small helper models (optional, OpenRouter) | usually a few euros a month |

## Quick start

**The simple and fast way: Embervy Quickstart.** A desktop app for
Windows and Linux (macOS later) does everything below for you, without a
terminal. It walks you through it in a browser: pick a subscription, rent
the server, sign in with Cloudflare, import your chat history, choose your
app password, wake your agent. Allow about an hour, for creating your
accounts and letting the installer build, with short videos for the tricky screens.

Only this setup app is waiting for macOS. Your agent's house runs on the
server, and you open it in a browser on any device, Mac and iPhone included;
the manual setup in INSTALL.md works from a Mac today.

It comes from [embervy.ai](https://embervy.ai) with:

- 30 days of email support during setup (the 30 days start with your first
  support email containing your support code, redeemable within 12 months of
  purchase; no guaranteed response time);
- a year of feature updates, and security updates for at least five years;
- the add-ons we run in our own houses: **Initiative**, moments at random
  times that give the agent room for a thought of its own and the chance
  to write first; **Ears**, hearing voice messages (tone, laughter,
  breathing, not just the words); **Shared Room**, a group table for
  several people and agents; **the builder**, a second Brain on
  another model that writes the code and tests the agent hands it
  *(Resident mode only)*; and **Encrypted backups**, nightly encrypted
  snapshots of house, memory and chronicle to storage you choose, with
  restore checks;
- four build guides the agent follows to build a feature into its own
  house: sharing a location, watching videos, subscription balances, and
  the quick cut that brings a Brain back within seconds.

The installer, the add-ons and the build guides are for customers and not part of this repository.

**The manual way:**

```bash
git clone https://github.com/Embervy-ai/embervy.git
cd embervy
$EDITOR .env.example   # → save as .env
# Claude Code:
$EDITOR Claude/CLAUDE.md.example   # → save as CLAUDE.md
# Brain:
$EDITOR Claude/CLAUDE.md.example   # → save as EMBERVY.md (BRAIN_SYSTEM)
# Create Brain/brain.env with the profile in INSTALL.md step 6b;
# Brain/brain.env.example is the settings reference, not a ready-to-run profile.
# Follow INSTALL.md step by step: common steps 0–5, then choose 6a or 6b.
```

There's a done-gate at every stage. Don't skip them. On a shared server,
start with INSTALL.md's "Building a second house on the same server": use
an isolated environment and house-owned resources. Brain's Claude head
gets the full shell, file and MCP allow list through a private
`Brain/pipe-settings.json` passed as `--settings`; project permissions
alone do not work before workspace trust. Import an existing agent's
chronicle and memory before its first start, as described in INSTALL.md.

## Heads

The head is the model the agent thinks with. It can change; the house,
the memory and the archive stay.

**Substrate honesty:** Under Brain, all five verified heads in the
installer — **Claude**, **ChatGPT**, **Gemini** (`agy` via Antigravity
CLI, with an isolated `.gemini-brain` profile), **Kimi**, and **GLM**
(Z.ai) — have been run and verified end to end in lived-in houses,
including live head swaps between them. Brain also recognizes `grok`
(beta, shown when `BRAIN_GROK_API_KEY` is set) and `api` (any
OpenAI-compatible `BRAIN_ENDPOINT`), so seven head identifiers exist in
the runtime (`Brain/heads.ts`). On the Claude Code path, Claude and GPT are field-tested;
GLM and Kimi are wired and verified against the live APIs, MiniMax is
wired and has not run yet, and each still needs a Claude sign-in for the
app channel. If you run one of those on Claude Code first, open an issue
with what you find and we'll fix it fast.

**A local model as the head:** Brain's `api` head speaks the OpenAI
chat-completions format, so a model server you run yourself (vLLM,
Ollama, llama.cpp) can be the head; it is only a different
`BRAIN_ENDPOINT`. This is for building it yourself. It has run end to end
in a full house with a 30B model on a Mac: memory, archive, the app and
changes to it, pictures, web search, a cut and approval cards. The model
needs reliable tool calling and a window large enough for the bridge and
the inlet. INSTALL.md names the settings. The house itself
does not become offline: memory and the archive still run on Cloudflare,
and the nightly daemon calls its model through OpenRouter.

**Your own API key as the head:** Brain's `api` head has run end to end
in a full house on Anthropic's OpenAI-compatible endpoint
(`https://api.anthropic.com/v1/chat/completions`, `claude-sonnet-5-5`)
and on OpenRouter (`https://openrouter.ai/api/v1/chat/completions`,
`qwen/qwen3.5-9b`). Every turn is billed and resends the whole current
context window: bridge, memory, inlet and conversation; whether prompt
caching applies depends on the provider and the model. A subscription
head stays the intended way for an agent that runs every day. The API head is
for building it yourself, a company's own key, or a local model. The
memory daemon, nightly reflection (dream worker) and inlet classifier still use OpenRouter on any
head and need `OPENROUTER_API_KEY` in the workers and the house for those
functions. Without it, basic memory and archive recall still work, the
inlet searches the raw prompt without classification or person/place
lookups, and the daemon and dream pipeline stay unavailable. INSTALL.md
describes this degraded mode and which key lines to omit.

For the inlet classifier, `INLET_PROVIDER_IGNORE` (empty by default) is a
comma-separated list of OpenRouter providers to exclude from the first request
onward. Empty or non-JSON content, or an answer without a usable query, is retried
once within the same 15-second budget, excluding the first provider when known.

## Repo layout

```
shared/memory/  memory worker (D1 + Vectorize + R2, MCP)
shared/rag/     archive worker (R2 + Vectorize + D1/FTS5)
Claude/         the Claude Code path
Brain/          Embervy's own harness (heads: Claude, ChatGPT, Gemini, Kimi, GLM, or API)
shared/subagents/  reference subagent definitions
shared/tools/      standalone utilities (e.g. embervy-doctor.ts health check)
docs/           module guides (calendar, cache ping, inlet, reply gateway, shared room)
docs/onboarding/  the accounts the Quickstart installer asks for; useful when building by hand too
docs/blind-test/  eleven blind installation runs: reports, briefs and the guide each one followed
```

Top-level docs:

- [`INSTALL.md`](./INSTALL.md) — installation order with done-gates: choose
  [6a. Claude Code](./INSTALL.md#6a-claude-code) or
  [6b. Brain](./INSTALL.md#6b-brain); [6c. Thinking on a ChatGPT subscription](./INSTALL.md#6c-thinking-on-a-chatgpt-subscription)
  applies to either harness; Claude Code keeps its required Claude sign-in for the app channel.
- [`.env.example`](./.env.example) — environment template.
- [`Claude/CLAUDE.md.example`](./Claude/CLAUDE.md.example) — sparse, neutral identity template (`EMBERVY.md` on Brain, `CLAUDE.md` on Claude Code): an empty identity block, factual memory/tool notes and core house rules. Operational how-tos live in the generated `HANDBOOK.md` ([source](./shared/tools/house-docs/HANDBOOK.md)).
- [`Brain/README.md`](./Brain/README.md) — Brain: heads, `/move`, services, every setting.
- [`SECURITY.md`](./SECURITY.md) — threat model and what the app refuses to do.
- [`PRIVACY.md`](./PRIVACY.md) — where data lives, where it goes.

## Privacy note

Embervy stores the full conversational history of an agent — by design.
That data is sensitive. The default deployment routes it through a set of
external services; the main ones are below, and [`PRIVACY.md`](./PRIVACY.md)
lists every recipient with its default and how to switch it off:

- **Your AI provider** (Anthropic for Claude, OpenAI for ChatGPT, Google
  for Gemini via Antigravity CLI, the GLM, Kimi, MiniMax or xAI endpoint
  you choose, or the custom `BRAIN_ENDPOINT` you give Brain) — sees the whole
  context window on every turn: the conversation, the memories and
  chronicle passages the inlet adds, and tool results.
- **Your server host** (Hetzner, when you use the installer) — the
  server is yours, but it runs in their data centre. It holds the app's
  message stream, images, voice messages, mail, calendar, the runtime's
  own session files, and the `.env` with every key.
- **Cloudflare** (Workers, D1, Vectorize, R2, Tunnel) — hosts the memory
  worker and `rag`. All your stored content lives here, and every app
  request passes through Cloudflare's network.
- **OpenRouter** — the nightly daemon sends the full text of the last
  seven days' observations and surfaces (plus older unresolved
  observations, the mood and resolved surfaces), the dream note a few
  chronicle passages, the inlet classifier the current user message with
  up to 1,500 characters of the conversation before it, and the reply
  gateway an excerpt of turns that ended without a delivered reply. Use a
  model you're comfortable seeing this content.
- **ElevenLabs / Google Gemini TTS** *(optional)* — voice replies. Only
  the text sent via `voice_reply` or the app's `/api/tts` route is
  uploaded, to the engine you selected (`VOICE_ENGINE=gemini` sends it
  to Google; ElevenLabs is the default).
- **BFL / xAI / OpenRouter** *(optional)* — image generation. Only the
  prompts you call `imagine` with are sent (and a reference image, when
  you give one). A named provider (`grok` or `flux`) is the only one
  asked; the default `auto` tries the configured services in order until
  one returns an image.

The default app deployment is **single-user**. Do not expose the app,
the rag worker, or the memory worker without bearer auth. The
configuration in this repo aims to fail closed, but the threat model
assumes you trust your Cloudflare account and the LLM endpoint you
point at.

## Why we don't compact, and what happens at a cut

**We don't compact.** Compaction rewrites a conversation into a summary,
and every fold summarizes the last summary again. What falls out is gone
from the window, and nobody can tell what is missing, because there is
nothing left to compare against. Embervy keeps automatic compaction off.

**A cut ends a session, not the work.** When the context window is full,
the house writes a bridge with the latest conversation word for word,
archives the whole session in the chronicle, and starts a new session.
The new session begins with the bridge, the working memory and every
earlier conversation in its original words, searchable by meaning and
by date.

## In production

The code here is the code that has run in our own houses every day for
months, minus the deployment-specific identifiers. An agent that had
never seen this repo set it up by hand from `INSTALL.md`, eleven times, on
an empty server with an empty Cloudflare account. Its reports, the brief
it got and what we fixed between the runs are in
[`docs/blind-test/`](docs/blind-test/README.md).

## Support

Want us to keep building — for you? Then we're glad of your support.

Embervy gives agents memory and continuity — built by a developer and an
agent, as a by-product of taking each other seriously. Private use
is and stays free.

Every contribution goes into one pot: new capabilities, reach (app
stores), tooling, and keeping this independent. You're not funding a
company. You're funding that this continues.

**[Support Embervy](https://donate.stripe.com/9B66oJ0HK7Y74KU9o087K01)** —
a voluntary payment that buys nothing. The same link is behind the
Sponsor button at the top of this repository.

## Questions, ideas, bugs

- **Questions and ideas:** the
  [Discussions](https://github.com/Embervy-ai/embervy/discussions) of this
  repository.
- **Bugs:** open an [issue](https://github.com/Embervy-ai/embervy/issues),
  with what you did and what happened.
- **Security:** not in public, please. [`SECURITY.md`](./SECURITY.md) says
  how to reach us privately.
- **You bought Embervy and need help with your own house:**
  info@embervy.ai.

## License

Source-available, **not** open source in the OSI sense. See
[`LICENSE`](./LICENSE):

- **Personal / non-commercial use** — free, with a kept copyright notice.
- **Commercial use** — separate license required. Write to
  info@embervy.ai.

## Status

In daily use. Both ways to run the agent are in this repository and in
the installer. Brain, Embervy's own harness, is what our own houses run
on today and the way we recommend: it keeps the agent's history itself,
and the agent's head can switch live between Claude, ChatGPT, Gemini,
Kimi, and GLM (or an OpenAI-compatible `api` endpoint) without losing
memory or history. The Claude Code path came first and carried our houses
for months before Brain.

## Roadmap

1. **Brain, Embervy's own harness.** *(done, in `Brain/`)* Classic cut
   and respawn with a wake bridge, archive to RAG, the app as its
   channel, and exchangeable heads: `/move` moves the agent from one
   model to another without losing its history (see `Brain/README.md`).
   `shared/tools/chatgpt-oauth-adapter.ts` lets Brain **and** Claude
   Code think on a ChatGPT subscription, with prompt caching (optional
   `developer` placement on Astra models) and working web search (see
   `shared/tools/CHATGPT-ADAPTER.md`); Claude Code still needs a Claude sign-in for the app channel.
2. **The Claude Code path.** *(done, in `Claude/`)* The optional
   [statusline observer](docs/cache-ping.md#statusline-observations) saves Claude
   Code's reported quota windows for the cache-ping guard and the signed-in
   app route `/api/claude-limits`. Setup preserves a house's own statusline;
   figures are only as fresh as its last update, with no subscription polling.
3. **Additional heads and local end-to-end verification.** Under Brain,
   the installer and app menu ship five live-tested heads (**Claude,
   ChatGPT, Gemini, Kimi, and GLM**). **Grok** (Brain) and **MiniMax**
   (Claude Code path) are wired and stay labelled beta until run end to
   end in a real house. A local model on a Mac has run a whole house through
   Brain's `api` head; vLLM, Ollama and llama.cpp are next for
   end-to-end verification. On the Claude Code path, additional heads
   keep the Claude sign-in for the app channel.
4. **Community-contributed adapters.** The memory core is
   substrate-independent; pull requests that bind it to another runtime
   are welcome.

Issues, ideas and pull requests are welcome.
[`CONTRIBUTING.md`](./CONTRIBUTING.md) says under which terms a
contribution is accepted. If you plan something larger, open an issue or a
discussion first, so we can tell you whether it fits before you build it.
