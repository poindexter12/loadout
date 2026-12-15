---
name: model-gateway
description: >-
  Set up, update, or diagnose the local ChatGPT/Codex gateway for Claude Code's /model picker. Use
  for gateway setup, pinning a tree's Codex account, login, model visibility, routing, or failures.
---

# model-gateway

A local shim router this plugin owns gives Claude Code native access to the user's ChatGPT
subscription models. `ANTHROPIC_BASE_URL` points at the shim: requests for `claude-gpt-*` models
are un-prefixed, translated from the Anthropic Messages API, and sent directly to the ChatGPT Codex
backend (`https://chatgpt.com/backend-api/codex/responses`) with the Codex CLI login pinned for this
Claude config tree (see "Codex account" below). claude-code-proxy is used only on the one-release
`CODEX_GATEWAY_CODEX_BACKEND=proxy` escape hatch. `claude-gemini-*` models are
un-prefixed and go to a local antigravity-claude-proxy (installed separately from
https://github.com/badrisnarayanan/antigravity-claude-proxy or the `antigravity-claude-proxy`
npm package; default http://127.0.0.1:18766, override
with `CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT`; it needs its own `antigravity-claude-proxy accounts
add` Google login and is advertised only while its `/v1/models` answers), everything else passes through
to api.anthropic.com with the user's normal claude.ai login. The shim's `/v1/models` advertises
Codex models with a `claude-` prefix because Claude Code's model discovery drops ids that don't
start with `claude`/`anthropic`. That prefix is shared with the real Anthropic ids, so the route
is decided by the backend family segment (`claude-gpt-*`, `claude-grok-*`, `claude-gemini-*`), never by the prefix.

All commands: `node "${CLAUDE_PLUGIN_ROOT}/bin/model-gateway.js" <command>`

## First-time setup

Project-local wiring is the standard setup. `env --write-project` writes the current project's `.claude/settings.local.json`, so the gateway stays configured for this project's sessions and executor worktrees without putting a machine-local endpoint in a committed file. `setup` uses the same project-local target by default.

`env --write-user` remains an opt-in shared fallback for people who deliberately want one gateway URL in the active config dir's `settings.json` (`$CLAUDE_CONFIG_DIR/settings.json`, defaulting to `~/.claude/settings.json`) across every project. Claude Code gives a current project's `settings.local.json` higher precedence, so `doctor` marks the winner `[effective]`, names both files, and says that project-local wiring wins when their gateway modes disagree.

The first-run order matters:

1. Install Model Gateway at the recommended project scope.
2. Reload plugins so the new skill is available.
3. Invoke this skill and run `setup`.
4. If setup prints `Codex account: ...` with a `next:` line, the tree has no usable Codex login. Follow "Codex account" below, then run `setup` again. The second setup finishes the wiring and project confirmation.
5. After the project wiring is confirmed, tell the user to fully restart the Claude Code process for this same project before selecting a model.

A plugin reload alone does not reload settings or the picker cache. Do not tell the user to select a new row until that full restart is complete.

The SessionStart hook injects a one-line nudge while the gateway is in any half-configured
state; act on it. The user sees that same line in the transcript, because a state only they can fix used to
reach the model alone. Anything routine stays out of it, and the hook always exits 0 so the line survives:
run `ensure` yourself when you need an exit code or a current answer. The hook returns at once: it hands the
registry breadcrumb and `ensure --quiet` to one detached background process (skipped while another `ensure`
holds its lock), so the line you see is the status that previous check recorded for this project, marked with
its check time. A project with no recorded status falls back to `ensure.lastResult.json`, and only when that
was a failure or "not set up". `setup` is one-shot and idempotent: it starts everything and checks the
pinned Codex account (on the proxy escape hatch it also downloads the sha256-verified claude-code-proxy
binary). Re-running it later is also the upgrade path. A newer cached Model Gateway version replaces an older sibling version from the same marketplace and plugin name. A different marketplace, plugin name, or non-cache install stays foreign and is refused.

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/model-gateway.js" setup
# only if setup says no usable Codex account (see "Codex account"):
#   the user runs: CODEX_HOME=<dir> codex login
node "${CLAUDE_PLUGIN_ROOT}/bin/model-gateway.js" codex-account set --codex-home <dir>
node "${CLAUDE_PLUGIN_ROOT}/bin/model-gateway.js" setup    # finishes the wiring
```

`env --write-project` writes this project's `.claude/settings.local.json`.
Use `env --write-user` only when the user wants a shared fallback across projects. If both are
present, project-local wiring wins: `doctor` marks it `[effective]`, names the shadowed user file,
and fails when their gateway modes differ. All wiring changes apply to new Claude Code sessions,
so restart after the write. The Codex rows appear in `/model` labeled "From gateway".

The winning `ANTHROPIC_BASE_URL` source follows Claude Code's precedence: process environment,
current-project `.claude/settings.local.json`, project `.claude/settings.json`, then the
user `settings.json` in the active config dir (`$CLAUDE_CONFIG_DIR`, default `~/.claude`). A process export always wins, so settings writes cannot replace it.

`env --write-user --reconcile` is confirmation-gated. Plain `env --write-user` writes the shared
user fallback, then lists recorded projects whose local URL differs without changing their files.
The confirmed command removes only Model Gateway-owned keys from those other projects'
`.claude/settings.local.json` files: its base URL, the three Claude alias pins, and static gateway
flags whose values equal plugin defaults. It leaves unrelated settings alone, skips projects already
agreeing, cannot change `process.env`, and needs a restart to affect a new session.
Discovery needs Claude Code v2.1.129+; `models` shows exactly what the shim advertises. Claude Code
only refetches gateway discovery when it has an API-key credential. OAuth subscriptions do not give it
one, so Model Gateway writes Claude Code's discovery cache whenever its advertised list changes.

Restart remains necessary to surface new rows in `/model`: Claude Code reads the picker cache once at
session start. `/reload-plugins` does not reload it. Restoring or refreshing auth on an already-wired
install needs no restart of the current Claude Code process: the shim reads the pinned `auth.json` on
every token load, so once the user logs in again with the pinned account (`CODEX_HOME=<dir> codex login`),
the next request routes through cleanly. Settings, discovery-cache, plugin, or model-row changes do need a full restart of the affected project process. Keep these two recovery paths separate. On the proxy escape hatch only, the shim supervisor also probes the proxy's `/v1/models` endpoint
while it runs, restarting a proxy that stays unavailable across consecutive checks with single-flight bounded
backoff. A proxy that misses a single probe while it still holds its port is left alone, so a slow answer never
costs a live request. It leaves a healthy proxy alone. Recovery output remains in `$CLAUDE_CONFIG_DIR/model-gateway/logs/guardian.log`; bounded lifecycle records in
`$CLAUDE_CONFIG_DIR/model-gateway/logs/lifecycle.jsonl` identify supervisor, worker, and proxy PIDs, orderly
stop/restart requests, observed exits, and recovery outcomes. Use `doctor` to print the evidence path and
the last observed exit. An OS termination or force-killed supervisor may leave no final record, so treat an
absent exit record as absence of evidence, not a clean shutdown. Cleanup kills recorded PIDs only when the
live command still identifies this install and the record matches its command or start time. A stale record is
deleted without stopping its reused PID; `doctor` prints `stale pid
file guardian: PID <pid> is now <command>`. Proxy recovery stops a listener using the shared proxy binary only
when the live process tree proves it descends from the recovering supervisor. A matching shared binary alone
never proves ownership. This matters when an agent is mid-orchestration
(e.g. dispatching Codex subagents through the gateway): do not tell the user to restart Claude Code just to
bring auth back, or you kill the session that was about to use it.

## Codex account

Each Claude config tree pins exactly one Codex CLI login in
`$CLAUDE_CONFIG_DIR/model-gateway/codex-account.json` (`codexHome`, `accountId`, `email`). That pin is
the only authority: the gateway never reads `CODEX_HOME` from its environment, `~/.codex`, or
claude-code-proxy's login, and nothing pins automatically. Keeping work and personal accounts apart is
the point, so never pick the account for the user.

To pin a tree:

1. Get the suggested Codex home from the `next:` line `setup` prints. `login` and an unpinned
   `codex-account show` print the same `node "<cli>" codex-account set --codex-home <dir>` command. A tree at
   `~/.<account>/claude` (or `~/.claude-<account>`) suggests `~/.<account>/codex`; the default `~/.claude`
   tree gets a `<dir>` placeholder, so ask the user which directory to use. Confirm with the user which
   account belongs in this tree.
2. The user runs `CODEX_HOME=<dir> codex login` themselves; it opens a browser (suggest
   `! CODEX_HOME=<dir> codex login` for a real TTY). `model-gateway login` does not do this in direct mode:
   it only prints the same two commands.
3. Run `node "${CLAUDE_PLUGIN_ROOT}/bin/model-gateway.js" codex-account set --codex-home <dir>`. It prints
   `codex account pinned for this tree: <email> (account <id>), Codex home <dir>`. Read the email back to
   the user so they can confirm it is the right account. Then run `setup` (or `ensure`) so the model list
   refreshes.

Never pin `~/.codex`, and do not suggest it: `codex-account set` refuses it (`default-home-refused`), even
through a symlink, because any unconfigured Codex CLI writes there, so its login cannot prove which account
it is. `set` also refuses an `auth.json` that lacks an account id or an id_token email.

`codex-account show` prints `codex account: <email> (account <id>)`, `codex home: <dir>`, and either
`live login: matches the pin` or `live login: REFUSED (<code>): <reason>` (exit 1). `doctor` prints
`codex account: pinned to <email> (account <id>), Codex home <dir>` and
`codex login: <dir>/auth.json is the pinned identity (<email>)`, or `codex account: NOT PINNED: ...` /
`codex login: REFUSED (<code>): ...`. Readiness (`/healthz`, `catalog.json` `providers.codex`) reports the
same code as its state.

The shim checks the identity on every token load and after every refresh. An unpinned tree or a
mismatched login is refused with HTTP 401 before anything is sent to Codex, with the guidance in the
message. No refusal falls back to another login, the proxy, or Anthropic. While a tree is not usable, no Codex rows are advertised. Codes and the fix for each:

- `unpinned`, `invalid-pin`: pin the tree as above.
- `identity-mismatch`: the login in the pinned Codex home is now a different account (the message names
  both). Have the user log in again there with the pinned account, or, only if they say the tree should
  change accounts, re-pin with `codex-account set`.
- `auth-missing`, `auth-invalid`, `refresh-failed`: the user runs `CODEX_HOME=<dir> codex login` with the
  pinned account. No restart is needed.
- `models-cache-empty`: the pinned home's `models_cache.json` lists no `gpt-*` models. The user runs
  `CODEX_HOME=<dir> codex` once.

New Codex models come from the pinned login's `models_cache.json`, which the Codex CLI refreshes when it
runs. To pick up a newly released model, the user runs `CODEX_HOME=<dir> codex` once; the shim rereads the
cache within a minute (or at once on `ensure`), and a full Claude Code restart shows the row in `/model`.

**Escape hatch.** `CODEX_GATEWAY_CODEX_BACKEND=proxy` routes Codex through claude-code-proxy for one more
release: `setup` downloads it, `login` (browser OAuth; `--device` for headless) signs it in with the login in
`~/.config/claude-code-proxy/`, and the supervisor watches it. That login is shared by every tree, which is
the cross-account leak the direct backend exists to close, so suggest it only when the user asks or the
direct backend is broken. The variable must be in the environment of Claude Code and the gateway commands;
restart the gateway (`stop`, then `setup`) after changing it. `status` and `doctor` print
`codex backend: direct (...)` or `codex backend: proxy (...)`, so check that line before diagnosing.

## Selecting models

- `/model` picker: rows like "GPT-5.6-sol (Codex)" and "Grok 4.5".
- Grok rows are advertised ONLY when Grok CLI auth is present (`~/.grok/auth.json`, or `CODEX_GATEWAY_GROK_HOME`). Both the shim's boot catalog and its `refreshModels()` consult the same `getGrokReadiness()`, so the two never disagree. A missing Grok row therefore means "not signed in", not "shim broken": run `grok` and log in, then restart Claude Code. Typing `/model claude-grok-4.5[1m]` still routes and still refuses with the readGrokAuth message — gating is advertisement-only.
- Typed: `/model claude-gpt-5.6-sol[1m]` or `/model claude-grok-4.5[1m]`. The picker and Sidequest catalog emit those exact ids. The suffix is stripped before routing to Codex or Grok.
- `lib/runtime.js`'s exported `MODEL_WINDOW_POLICY` is the sole authority for gateway backend windows, picker aliases, advertised windows, and sentry mode. GPT-5.6 Sol, Terra, Luna, and GPT-6 Astra are measured rows. GPT ids absent from the table are deliberately advertised through its explicitly unmeasured 920k default, rather than silently inheriting a window. Grok 4.5 is a measured 500k row and now has the `[1m]` picker alias.
- Codex GPT-5.6 through the ChatGPT Codex product (the subscription login this gateway routes to, not the pay-per-token API) accepted 920,012 input tokens and refused 935,012 on 2026-09-05 through claude-code-proxy 0.1.35 (upstream 55bf0b58). The shim advertises `920000` by default. Its synthetic 413 trigger is the smaller of `CODEX_GATEWAY_COMPACT_TRIGGER` when set and the policy row's backend window minus 40k tokens. `CODEX_GATEWAY_COMPACT_TRIGGER` is a ceiling, never an override of that headroom. With the optional client `autoCompactWindow` cap at `325000`, Claude Code compacts around `292000`, so the sentry is a backstop that normally does not fire. `CODEX_GATEWAY_CONTEXT_WINDOW` overrides every advertised Codex window. Claude Code 2.1.261 ignores a settings-file `CLAUDE_CODE_MAX_CONTEXT_TOKENS` value for its own unrecognized-model resolver, so rows above 200k use their policy's recognized `[1m]` alias. That alias gives Claude Code a 1M client window, the closest available setting to the verified 920k backend window; it does not promise a 1M backend input limit. A lower explicit `autoCompactWindow` still wins. Use `/context` to inspect the selected model and effective cap.
- Claude models (opus/sonnet/fable, with or without `[1m]`) keep their OWN separate native windows
  and compaction limits: the shim forwards their requests byte-identically to Anthropic and never
  applies Codex window advertisement or error rewriting to them. The env block pins the current
  real 1M aliases (Opus, Sonnet, Fable) to `[1m]` ids so a gateway session on one gets its full 1M
  window instead of the 200k gateway default; Haiku stays unpinned (it's 200k). An `env --write-*`
  command resolves those aliases through the installed Claude CLI's credential-free headless probe;
  SessionStart refreshes its cache after the CLI changes or the cache ages out. A failed probe keeps
  the last good pin, then a shipped safe default. Set a persistent per-alias override with
  `pin --opus claude-opus-4-8[1m]` (same for `--sonnet` and `--fable`), or use `pin --opus default`
  to return to auto-detection. Overrides always win. `pin` with no arguments shows each effective
  pin and whether it is overridden. Overrides live in `$CLAUDE_CONFIG_DIR/model-gateway/pins.json`, outside
  the plugin cache. After a pin change or Claude CLI upgrade, run `env --write-project` (or
  `env --write-user` for a shared fallback) and start a new Claude Code session; changing a saved value alone cannot alter
  an open session.
- Do NOT set a
  global `CLAUDE_CODE_AUTO_COMPACT_WINDOW`: it applies to both providers and can make Codex
  `/compact` fail after history already exceeds the Codex limit.
- Caution: loading a huge reference skill (e.g. `claude-api`, ~800k chars) in a single turn can
  spike Codex context past the point proactive compaction can recover from. Prefer pulling large
  references incrementally on Codex models.
- The advertised Codex rows are the pinned login's `models_cache.json` models, each followed by a `-fast` variant and, only for allowlisted models (`CODEX_ULTRAFAST_MODELS` in `lib/runtime.js`), `-ultrafast`; a disallowed `-ultrafast` is refused with 400. A model the cache records but the policy table does not measure uses the cache's window. A `models.json` file cannot add a Codex row; a missing new model means the Codex CLI has not refreshed the cache (see "Codex account"). `/v1/messages/count_tokens` for a Codex model is answered locally from a deliberately high estimate and never forwarded.
- **RC-compat and missing Codex rows**: Remote Control and the Codex/Grok rows in `/model` cannot
  both work. RC-compatibility points `ANTHROPIC_BASE_URL` at `api.anthropic.com`, and Claude Code
  disables gateway model discovery for that host. The gateway still routes explicit ids: type
  `/model claude-gpt-5.6-terra[1m]`, and Claude Code accepts and saves it as the default. Disabling
  compatibility restores the picker rows. Sidequest dispatch is unaffected because it resolves its
  explicit route marker and never uses picker discovery.
- Claude models keep working normally at the same time (passthrough path); subagents can mix tiers
  freely.

## Local gateway records

Request-route logging is enabled by default. It writes metadata-only JSONL records to
`$CLAUDE_CONFIG_DIR/model-gateway/logs/request-routes.jsonl`: timestamp, backend, model, request path, route and
effort when present, safe session and agent correlation ids, and dispatch-marker length when present. It
never writes request bodies, prompts, messages, tools, authentication, or arbitrary headers. Honor a user
request to disable it by setting `CODEX_GATEWAY_REQUEST_LOG=0` before the shim starts, then restart the shim
through `setup` or `ensure`. The value is read when the shim process starts, so `/reload-plugins` does not
change an already-running shim. `CODEX_GATEWAY_REQUEST_LOG_PATH` changes the file location.

Usage observability also writes one high-water JSON file per valid session under
`$CLAUDE_CONFIG_DIR/model-gateway/request-body/`. The filename is derived from the session id. Its contents are the
largest forwarded request-body byte count observed for that session and an observation timestamp. It does
not contain the request body. No retention period is promised for either local record.

For the confirmation-gated procedure, use the `remote-control-compatibility` skill. It manages the
plugin-marked hosts block, creates a backup before an elevated write, reconciles gateway mode, and
checks the final state. Do not edit the hosts file outside that procedure.

Claude Code's `/remote-control` only lights up when `ANTHROPIC_BASE_URL` is exactly the real
Anthropic host, which conflicts with gateway model discovery. Remote Control and the Codex/Grok rows
in `/model` cannot both work. Before enabling compatibility, tell the user that the rows disappear
from the picker, while explicit ids such as `/model claude-gpt-5.6-terra` still work and persist as
the default. Disabling compatibility restores the rows. model-gateway offers an opt-in, fully
reversible workaround:

- The user (never this plugin, never automatically) adds one hosts entry mapping
  `api.anthropic.com` to loopback — `127.0.0.1 api.anthropic.com` in `/etc/hosts` on supported
  macOS and Linux systems (needs `sudo`). If asked to help with this, tell the user the exact line
  and file, and that they need elevated privileges to save it; do not attempt to edit the hosts file
  yourself.
- `ensure`/`setup`/`doctor` detect the entry (read-only) and, only after confirming the shim can
  actually bind loopback port 80, switch `ANTHROPIC_BASE_URL` to `http://api.anthropic.com` and
  start a second listener on port 80 next to the account's usual loopback shim port. Exactly one line tells
  the user to restart Claude Code when the mode changes either direction.
- Removing the hosts entry, or port 80 becoming unavailable (no permission, or something else is
  using it), reverts to default mode automatically, again with one restart line.
- `doctor` reports the hosts entry (if any), whether port 80 actually bound (and why not if it
  didn't), and which mode each settings scope (user/project) is wired to.
- Test/advanced overrides: `CODEX_GATEWAY_HOSTS_FILE` (custom hosts path), `CODEX_GATEWAY_COMPAT_PORT`
  (port other than 80). Neither is needed for normal use.

## Day-2 operations

```bash
... status      # what's running
... doctor      # Codex backend and pinned account, ports, model count, settings wiring
... codex-account show   # pinned Codex account and whether the live login matches
... ensure      # start whatever is down (SessionStart runs it --quiet in a detached child)
... stop
... env --remove   # unwire Claude Code (do this BEFORE uninstalling the plugin)
```

`doctor` prints the full model-window table: backend and picker ids, backend and advertised windows,
Claude Code's resolved client window and compaction point, sentry mode and trigger, and the measurement
date. It includes Codex, Grok, and native Claude pin rows. Its model-id check is useful for stale shim ids,
but a `PASS` does not prove every supported model is present. On the direct backend a missing model
means the pinned login's `models_cache.json` does not list it: have the user run `CODEX_HOME=<dir> codex`
once, then fully restart Claude Code. On the proxy escape hatch, a proxy from 0.1.14 through 0.1.35 can
omit GPT-6 Astra while this check passes; Astra requires claude-code-proxy 0.1.36 or newer, so rerun
`setup` to fetch the latest release. A `models.json` edit cannot add a Codex row. A `FAIL` naming missing and extra ids means the shim is stale even when its version
matches: restart it through the normal `ensure` or `setup` path, then restart Claude Code sessions so the
picker re-discovers the rows.

Logs live in `$CLAUDE_CONFIG_DIR/model-gateway/logs/`. `guardian.log` has recovery output; `lifecycle.jsonl`
has bounded process evidence that `doctor` summarizes; `ensure` records there also name the caller's
`HOME`, config dir, derived ports and parent pid. Ports are per account tree: shim 18764 and
proxy 18765 apply only to the default tree (a config dir that is physically `~/.claude` under either
`$HOME` or the passwd home, so an overridden `HOME` does not move the port). Every other config dir
derives a stable even/odd pair in 20000-27999 from its path, so two accounts never share a gateway.
Override with `CODEX_GATEWAY_PORT` / `CODEX_GATEWAY_PROXY_PORT` (also the remedy for a rare
derived-port collision), but the env block and running processes must agree. A shim never serves
another account's sessions. The guardian pid record names its shim and proxy ports. When a caller
derives a different port than the healthy gateway already recorded in the same state dir, `ensure`
leaves that gateway running, starts nothing, and prints `model-gateway: WARNING: port mismatch` naming
both ports, the caller's `HOME` and config dir: fix that caller (drop its `HOME` override or set the
port overrides), never stop the healthy gateway to make the warning go away. The orphan reap that
start and recovery paths run never kills a recorded gateway whose shim answers `/healthz` as that
gateway; explicit `stop` is unchanged. When readiness reports the port is held by a different install root, rerunning
`ensure` cannot fix it and that process must never be stopped from here: manage it from the account
that owns it, or set the port overrides for this account.

## Failure modes worth knowing

- **Every request fails after wiring**: a SessionStart hook can time out while it starts the shim. Claude Code cancels that hook, and a directly spawned supervisor can die with its process tree before it records an exit. Model Gateway launches the supervisor outside that tree and stops waiting before the hook budget, but if this is an older install or it still repeats, run
  `doctor`, check logs. Worst case `env --remove` restores stock behavior instantly.
- **ECONNREFUSED in a project after the plugin was disabled or the gateway stopped**: the project's
  `settings.local.json` (or committed `settings.json`) still sets `ANTHROPIC_BASE_URL` to the shim
  port. `doctor` WARNs about every project recorded in `wired-projects.json` that is still wired
  while the plugin is disabled in the active tree or the shim is not listening, and prints that
  project's exact `cd "<project>" && node "<cli>" env --remove` command (wiring in a committed
  `settings.json` is named for deletion by hand). Doctor removes nothing itself; offer the user
  the printed command. It also lists registry entries whose directory is gone or whose settings no
  longer point at the gateway, and drops them only for `doctor --prune-wired-projects`.
  `update-loadout` prints the same list (via `wired-projects`) when it skips a disabled gateway.
- **Codex sessions drop while this plugin's suite runs**: this version scopes fixture cleanup to
  the test gateway home, so the suite never touches the installed gateway. If it happens after
  updating, run `doctor` and include its supervisor conflict line and lifecycle evidence.
- **Codex models error, Claude models fine**: start with `doctor`. On the direct backend, a 401
  `authentication_error` is a Codex account refusal; its code and fix are in "Codex account". A 429
  is the Codex plan's rate limit, not Anthropic's. A 413 `request_too_large` is a context overflow.
  On the proxy escape hatch, check `login` state (`doctor` shows auth), then the proxy log; OpenAI
  gates non-Codex clients by request fingerprint, so a proxy whose requests die mid-stream may need
  re-running `setup` (it fetches the latest release).
- **Lifecycle refuses an unidentified listener**: startup, stop, supervisor replacement, drain, and
  worker restart require positive shim listener ownership before cleanup or control HTTP. A bound port
  with no discoverable PID, missing command line, or failed inspection stays untouched. Retry `ensure`
  or `stop` after process inspection is available; do not kill an unconfirmed listener or bypass the
  refusal with a direct `/drain` or `/restart` request. Confirmed older cache siblings may be replaced;
  a foreign install must be managed through its own install.
- **Two `ensure` invocations overlap** (e.g. two sessions starting close together): `ensure`
  claims an exclusive `ensure.lock` in the gateway state dir before deciding recovery is needed. A
  second, concurrent `ensure` waits briefly for the first to finish and reports its actual outcome
  rather than independently observing the same symptom and starting its own recovery; a lock left by
  a process that is no longer alive is reclaimed, not blocked on forever, and so is one past an
  absolute age cap whatever its pid reports, so a holder that died and had its pid recycled onto an
  unrelated live process cannot deadlock recovery. Releasing only ever frees a lock the releasing
  process still holds, so a reclaimed-from holder cannot delete its successor's lock. `startAll` (the routine
  behind `ensure`/`setup`/SessionStart) also requires three consecutive failed shim-health probes
  before it will stop a bound-but-unresponsive supervisor, and a racer whose own startup wait times
  out still reports ready if a final authoritative check finds the gateway actually serving. Together
  these close the 2026-09-14 incident where two concurrent `ensure`s each tore down, on one bad probe,
  a supervisor that had been healthy for 16 hours.
- **Proxy recovery cannot confirm ownership**: three consecutive failed health probes are required
  before recovering a still-bound proxy. Ownership probes use `CODEX_GATEWAY_PROBE_TIMEOUT_MS`
  (2 seconds by default). An inspection failure stays retryable: recovery leaves the listener alone,
  records `owner-unknown` when process inspection is inconclusive, and tries again after backoff.
  Linux discovery retains the `/proc` fallback when `lsof` is unavailable. Shutdown kills and reaps
  probe children. A confirmed foreign owner is refused and never replaced. Account-specific state
  and socket paths remain isolated.
- **`doctor` shows `Not authenticated` right after an upgrade (proxy escape hatch only)**: bumping the proxy binary (e.g.
  0.1.10 → 0.1.17 via `setup`) can invalidate the credential the old version accepted — the new
  binary reads it as not authenticated and `setup` stops before wiring. Fix: re-run `login`, then
  `setup` again to finish. Until then every Codex model is down, so any run that routes to
  Codex (a whole sidequest board of Codex-tier tickets, for one) stalls entirely.
- **A Codex model (for example GPT-6 Astra) is missing from `/model`**: on the direct backend, check `codex-account show` first, then whether the pinned home's `models_cache.json` lists the model. If not, the user runs `CODEX_HOME=<dir> codex` once so the CLI refreshes it, then fully restarts Claude Code. If the cache still omits it, that account's plan does not offer it. On the proxy escape hatch, Astra requires claude-code-proxy 0.1.36 or newer; re-run `setup` to fetch the latest GitHub release. Do not propose `models.json`: it cannot add a Codex row.
- **No "From gateway" rows in /model**: discovery is off (`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`
  missing), Claude Code < v2.1.129, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set (it
  disables discovery), or RC-compatibility is active. Claude Code only refetches discovery with an
  API-key credential, so OAuth users rely on Model Gateway's cache write. Run `doctor` to check the
  cache, then restart Claude Code after it updates; `/reload-plugins` does not reload picker rows.
- **Thinking/reasoning**: on the direct backend, Codex's reasoning summary streams as thinking
  blocks when Codex sends one, and each block's signature carries the encrypted reasoning so it
  replays on the next turn. A signature minted for another account (or the proxy's legacy `ccp:`
  form) is dropped instead of replayed, so a session that began on the proxy loses its earlier
  reasoning items once; that is harmless.
- **Permission mode flips to "accept edits on" during Codex sessions**: caused by GPT models
  calling the plan-mode tools; an approved ExitPlanMode downgrades the mode instead of
  restoring it (anthropics/claude-code#39973). The shim strips EnterPlanMode/ExitPlanMode from
  Codex-bound requests since 0.2.1, so this shouldn't recur; if it does, make sure the shim was
  restarted (`stop` + `start`). Shift+Tab restores the mode in an affected session. Escape
  hatch to re-enable plan tools: `CODEX_GATEWAY_KEEP_PLAN_TOOLS=1`.
- **Codex or Grok requests fail with `400 Invalid schema for function '<Tool>'`**: OpenAI-shaped
  backends validate every tool's JSON Schema `pattern` against ECMA-262 and refuse Unicode property
  escapes (`\p{...}`) and lookbehind. A single offending tool fails the whole request before it
  reaches the model, and Claude Code's Artifact tool carries such a pattern on its `field`
  parameter. The shim strips only the unsupported `pattern` values from Codex- and Grok-bound tool
  schemas, leaving parseable ones intact so the model still sees the useful constraints; a
  malformed argument then fails at the tool instead of at the API. Claude-bound requests are never
  touched. If it recurs, read the tool name out of the error and confirm the shim actually
  restarted (`stop` + `start`).
