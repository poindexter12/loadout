---
title: Model Gateway
description: Add ChatGPT/Codex and Grok subscription models, and Antigravity Gemini models, to Claude Code.
---

Model Gateway adds subscription-backed GPT and Grok models, and Antigravity-backed Gemini models, to Claude Code. Claude Code v2.1.129+ can show those gateway models in its `/model` picker. Claude models keep using Anthropic normally.

## Install

Run these in Claude Code:

```text
/plugin marketplace add poindexter12/loadout
/plugin install model-gateway@loadout --scope project
```

Reload the plugin, then start the Model Gateway skill:

> Set up Model Gateway for me.

The skill runs `setup` with project-local wiring, installs and starts the local gateway, checks the Codex account pinned for this Claude Code config tree, and confirms the current project's `.claude/settings.local.json`. If setup says no Codex account is pinned, follow [Connect your Codex account](#connect-your-codex-account), then let Claude run `setup` again to finish and confirm the project wiring.

After the wiring is confirmed, fully restart the Claude Code process for that same project. A plugin reload alone does not reload the picker cache or the settings in the new process. Select a gateway model only after that restart.

Model Gateway writes `ANTHROPIC_BASE_URL` to `.claude/settings.local.json`, never the committed `.claude/settings.json`. That keeps your local gateway endpoint out of other people's checkouts. You can opt into one shared fallback URL in the `settings.json` of your active Claude config tree — `CLAUDE_CONFIG_DIR` when it is set, otherwise `~/.claude` — but a project's local setting wins. `model-gateway doctor` marks the effective source and calls out conflicting gateway modes.

If a project already points `ANTHROPIC_BASE_URL` at something that is neither this gateway nor `api.anthropic.com` (another local gateway, a relay, a corporate proxy), `setup` and `ensure` leave that settings file alone and print one line naming the URL. Only `model-gateway env --write-project` and `env --write-user` replace a base URL the gateway does not own, so an update can never silently reroute a project you wired by hand.

You may need to complete a browser sign-in or restart Claude Code. Claude will ask only when either step is actually needed.

## Connect your Codex account

Codex models are served directly by the ChatGPT Codex backend (`https://chatgpt.com/backend-api/codex/responses`), using a Codex CLI login that you pin to each Claude Code config tree. claude-code-proxy is no longer part of setup, and there is no separate ChatGPT login for the gateway. Each tree pins exactly one Codex login, so a work tree and a personal tree never use each other's account.

1. Log in with the Codex CLI into a dedicated Codex home for this tree. `setup`, `doctor` and the refusal message print the exact command for the tree you are in:

   ```bash
   CODEX_HOME=~/.<account>/codex codex login
   ```

   The suggestion follows where the config tree lives: a tree at `~/.<account>/claude` (or the older `~/.claude-<account>`) suggests `~/.<account>/codex`. The default `~/.claude` tree gets no suggestion, so choose a directory for it and use that.
2. Pin that login to the tree:

   ```bash
   model-gateway codex-account set --codex-home ~/.<account>/codex
   ```

   It reads `<dir>/auth.json`, records the account id and email in `$CLAUDE_CONFIG_DIR/model-gateway/codex-account.json`, and prints them (`codex account pinned for this tree: <email> (account <id>), Codex home <dir>`). Check that this is the account you meant. Claude runs this through the skill. Nothing ever pins an account automatically.
3. Let Claude run `setup` again. It prints `Codex account: <email> (account <id>), Codex home <dir>` and finishes the wiring.

`~/.codex` is refused as a Codex home, including through a symlink. It is the directory any unconfigured Codex CLI writes to, so whatever login it holds cannot prove which account it is. Log in to a dedicated directory instead.

The pin is the only authority for a tree's Codex login. The gateway does not read `CODEX_HOME` from its environment, `~/.codex`, or claude-code-proxy's login. Every time it loads or refreshes a token, it checks that `auth.json` is still the pinned account. If someone logs in as a different account in that directory, Codex requests are refused with HTTP 401, naming both identities. Until a tree is pinned, Codex requests are refused the same way with the setup command, no Codex rows are advertised, and nothing falls back to another login or to Anthropic. To recover, log in again with the pinned account (`CODEX_HOME=<dir> codex login`) or re-pin with `codex-account set`.

`model-gateway codex-account show` prints the pinned account, its Codex home, and whether the live login still matches (`live login: matches the pin`). `doctor` prints the same as `codex account: pinned to <email> (account <id>), Codex home <dir>` and `codex login: <dir>/auth.json is the pinned identity (<email>)`, or `codex login: REFUSED (<state>): <reason>` when it does not match.

### New Codex models

The Codex rows come from the pinned login's `models_cache.json`, which the Codex CLI refreshes when it runs. When OpenAI ships a model, run `CODEX_HOME=<dir> codex` once with the pinned Codex home so the CLI fetches the new list. The gateway rereads the cache within a minute (or at once when Claude runs `ensure`). Then fully restart Claude Code so `/model` shows the new rows. If the cache lists no `gpt-*` models, readiness reports `models-cache-empty` with the same command.

### Escape hatch: the proxy backend

For one release, setting `CODEX_GATEWAY_CODEX_BACKEND=proxy` routes Codex through claude-code-proxy again, with its own ChatGPT login in `~/.config/claude-code-proxy/` (`setup` downloads the proxy and `login` signs it in). That login is shared by every config tree, which is why it is no longer the default. Set the variable in the environment Claude Code and the gateway commands run in, then restart the gateway (`stop`, then `setup`). Unset it to return to the direct backend. The proxy backend will be removed in a later release.

## Pick a model

In Claude Code v2.1.129+, open `/model` and choose a row labeled `From gateway`. Claude Code only refetches gateway discovery
with an API-key credential. Model Gateway writes its discovery cache for OAuth subscriptions, and
new rows appear after a full Claude Code restart. `/reload-plugins` does not reload the picker cache.

- `claude-gpt-*[1m]` uses the ChatGPT/Codex subscription pinned for this config tree. The rows are the models in that login's `models_cache.json`, each with a `-fast` variant, plus `-ultrafast` where Codex allows it. `MODEL_WINDOW_POLICY` in Model Gateway's runtime is the authority for every gateway picker row. GPT-5.6 Sol, Terra, Luna, and GPT-6 Astra are measured rows. Other Codex rows use the window `models_cache.json` records for them, or the policy's explicit unmeasured 920k default when it records none.
- A `[1m]` alias gives Claude Code a 1M client window, but a lower explicit `autoCompactWindow` still wins. The optional `325000` setting is a cap, and with that cap the client compacts around `292000`. The alias is removed before forwarding to the backend and does not promise a 1M backend input limit. Use `/context` to inspect the selected model and effective cap.
- `claude-grok-4.5[1m]` uses your Grok subscription and is advertised only while the Grok CLI is installed and signed in. Without that sign-in the row is withheld from `/model` rather than shown as a row whose every request fails. Sign in with `grok`, then restart Claude Code to pick the row up. Its measured backend window is 500k. The alias is removed before requests reach the backend.
- `claude-gemini-*` routes to a local `antigravity-claude-proxy`, which speaks the Anthropic Messages API natively and signs in with a Google account — Model Gateway does not install or log into it for you. Install it from its project page, [antigravity-claude-proxy on GitHub](https://github.com/badrisnarayanan/antigravity-claude-proxy) (also published on npm), run it, and add an account with `antigravity-claude-proxy accounts add`. The rows are live-only: the gateway advertises whatever the proxy's `/v1/models` answers with, and while the proxy is down every Gemini row is withheld from `/model` rather than shown as a row whose every request fails. The gateway probes the proxy at `http://127.0.0.1:18766`; set `CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT` if yours listens elsewhere. With the proxy up, restart Claude Code to pick the rows up. `doctor`'s model-window table includes the live Gemini rows, and its readiness report has no local credential probe for Antigravity — the proxy checks the Google login per request.
- Claude models keep using Anthropic.

Sidequest can select these models automatically when both plugins are installed.

Reasoning effort travels on the request body as `output_config.effort`. A request naming a published gateway id already says which model it wants, so that body field is all the gateway needs: it is forwarded as the effort for the request, and leaving it out means the backend's own default rather than an error. Effort is passed through as given and never clamped. Only the virtual `claude-codex-auto` row is different — it names no model, so a Sidequest dispatch through it still has to carry Sidequest's route marker to say which one it meant. If a dispatch sends both, the marker's effort wins, so an older Sidequest pinned to the marker cannot have its effort changed silently.

## Daily use

There are no routine Model Gateway commands to remember. On the default direct backend the supervisor runs only the shim; claude-code-proxy is neither started nor watched. Only on the proxy escape hatch does the supervisor check the proxy's `/v1/models` endpoint, waiting for three consecutive failures before recovering a still-bound proxy with bounded backoff and leaving a healthy proxy alone. Startup, stop, supervisor replacement, drain, and worker restart leave a bound shim listener untouched unless its ownership is confirmed. If the PID or process inspection is unavailable, retry `ensure` or `stop` after inspection is available; do not kill an unidentified listener. Proxy recovery retries inconclusive ownership automatically after backoff. A confirmed foreign install is never stopped; manage it through its own install. Confirmed older cache siblings from the same marketplace can be replaced, while an older session leaves a newer shim running and asks you to reload plugins or restart Claude Code. Account-specific state and socket paths remain separate. Claude handles setup, updates, authentication checks, model discovery, and settings repair through the skill.

Model Gateway's SessionStart hook does not hold up the session. It is one quick node process that hands the registry breadcrumb and `ensure --quiet` to a single detached background process, then returns. That background `ensure` still launches a missing supervisor outside any hook's process tree and still gives up waiting after 12 seconds, so it always exits on its own. While one session's `ensure` is still running, other sessions starting at the same time skip launching another.

Because the check now runs in the background, what Claude is told at session start comes from the previous check for that project: the hook replays the status `ensure` recorded last time (for example "not wired" or "not signed in"), labelled with when it was taken. A project with no recorded status yet gets the last `ensure` outcome for the account, if it was a failure or "not set up". If the gateway is still starting, Claude asks you to retry the Codex model in a few seconds.

Two sessions (or any two `ensure` calls) can start close together. `ensure` claims an exclusive lockfile before it decides recovery is needed, so only one of an overlapping pair ever independently observes a symptom and starts recovery; the other waits briefly and reports that first invocation's actual outcome instead of racing it. A lock left behind by a process that is no longer alive is reclaimed rather than blocked on forever, as is a lock older than an absolute age cap, whatever its recorded pid reports — so a dead holder whose pid has since been recycled onto an unrelated live process cannot leave recovery deadlocked. `ensure` also now tolerates a single bad health probe rather than treating it as proof the gateway is down.

Each account tree's gateway listens on ports derived from its config dir: 18764 and 18765 for the default `~/.claude`, and a stable pair in 20000-27999 for any other tree. A config dir counts as the default tree when it is physically `~/.claude` under either `$HOME` or your login (passwd) home, so a process that overrides `HOME` but inherits `CLAUDE_CONFIG_DIR` derives the same ports as every other session on that account. If two callers sharing one config dir still derive different ports (for example, one has `CODEX_GATEWAY_PORT` set and the other does not), the second one no longer stops the first one's healthy gateway to start its own. It leaves the running gateway alone, starts nothing, and prints a `model-gateway: WARNING: port mismatch` line naming both ports, its `HOME` and its config dir. Fix that caller by removing its `HOME` override or setting `CODEX_GATEWAY_PORT` and `CODEX_GATEWAY_PROXY_PORT` to the ports in the warning. Every `ensure` record in `lifecycle.jsonl` names the caller's `HOME`, config dir, derived ports and parent process, so a mismatch can be traced to whoever started it. The cleanup of leftover gateway processes that startup and recovery run never stops a recorded gateway that is still answering its health check; an explicit `stop` still stops it.

When the gateway disappears or restarts, ask Claude to run `doctor`. It names `$CLAUDE_CONFIG_DIR/model-gateway/logs/lifecycle.jsonl` (the active config dir, default `~/.claude`) and says whether it found an observed supervisor, worker, or proxy exit. The bounded records include PIDs, orderly setup/stop/restart requests, signals, and recovery outcomes. A force-killed supervisor or OS termination can leave no final record, so a missing exit entry does not prove an orderly shutdown.

The gateway's append-only logs are size-capped. Each `ensure` rotates `proxy.log`, `guardian.log`, and `request-routes.jsonl` once any of them passes 10MB: the file is copied to a single `.1` predecessor and then truncated in place, so a running proxy or supervisor keeps writing into the live file. One predecessor is kept, so each log costs at most twice the cap on disk. `lifecycle.jsonl` and `shim.log` are not rotated.

Running Model Gateway's own suite uses a separate test home and never touches the installed gateway. Codex sessions dropping while tests ran was a supervisor cleanup bug, fixed in this version. Cleanup uses this home's recorded PIDs and targeted ownership checks only: the live command must still identify this install, and the recorded command or start time must match. A stale record is deleted without stopping its reused PID; `doctor` reports `stale pid file guardian: PID <pid> is now <command>`.

If a request fails with `502 model-gateway: the local gateway proxy is temporarily unreachable`, that names a brief connection drop (`ECONNREFUSED`/`ECONNRESET`/`EPIPE`) to the shim, most often mid-restart; recovery is automatic and the request is retried without any action needed. A 502 that instead says the failure "does not look like a transient restart" is not self-healing — run `model-gateway status`, then `doctor` if it persists.

A `429` on a `gpt-*` model is rewritten to say the codex backend, not Anthropic, is rate limiting the account, and that it is not your Claude usage limit. All `gpt-*` picker models route to the same codex backend, but throttling has been observed to hit one model at a time rather than the whole account, so switching to a different `gpt-*` model is worth trying. The reliable escape is a different backend — a `claude-*` model, or `grok-4.5` — neither of which touches codex. Otherwise wait for the codex limit to clear.

If something breaks, describe the symptom:

> My gateway models disappeared from `/model`. Diagnose and fix it.

> Codex fails, but Claude models still work. Repair Model Gateway.

## Troubleshooting model visibility

If every Codex row is missing, ask Claude to run `doctor`. A `codex account: NOT PINNED` or `codex login: REFUSED` line means the tree has no usable Codex login: follow [Connect your Codex account](#connect-your-codex-account). If one model is missing, such as a newly released one, the pinned login's `models_cache.json` does not list it yet. Run `CODEX_HOME=<dir> codex` once with the pinned Codex home, then fully restart Claude Code. A `models.json` edit cannot add a Codex row.

On the proxy escape hatch only, GPT-6 Astra needs claude-code-proxy 0.1.36 or newer. Rerunning `setup` fetches the latest release.

Authentication recovery has a different boundary. Log in again with the pinned account (`CODEX_HOME=<dir> codex login`). The gateway reads `auth.json` on every token load, so the next request uses the new login and no process restart is needed just for auth. Settings, discovery-cache, plugin, or model-row changes do require a full restart of the affected project process. `/reload-plugins` alone is not enough.

## Local gateway records

The shim writes request-route metadata to `$CLAUDE_CONFIG_DIR/model-gateway/logs/request-routes.jsonl` by default. Records contain the time, backend, model, request path, route and effort when present, and safe session or agent correlation fields. They do not contain request bodies, prompts, messages, tools, authentication, or arbitrary headers. Set `CODEX_GATEWAY_REQUEST_LOG=0` before the shim starts, then restart the shim through `setup` or `ensure`, to disable this route log. The setting is read by the shim process at startup. `CODEX_GATEWAY_REQUEST_LOG_PATH` changes the file location.

Usage observability also keeps one high-water JSON file per valid session under `$CLAUDE_CONFIG_DIR/model-gateway/request-body/`. It records only the largest forwarded request-body byte count seen for that session and an observation timestamp. It does not contain the request body. No retention period is promised for either local record.

Remote Control gives each project two choices.

### Use RC-compatibility mode

RC-compatibility keeps Model Gateway routed for the project. It maps `api.anthropic.com` to loopback in the hosts file and needs the gateway shim to bind port 80. Gateway rows disappear from `/model`, but only in RC-compatibility mode, explicit gateway ids such as `/model claude-gpt-5.6-terra` still work.

Tell Claude you want to enable, disable, or diagnose RC-compatibility. Its read-only diagnosis checks port 80 before any hosts-file change. If another process already holds the port, RC-compatibility cannot start until that process releases it. Docker Desktop is a common holder and is named in the refusal.

### Turn the gateway off for this project

To get Remote Control without RC-compatibility, remove only `ANTHROPIC_BASE_URL` from the `env` object in that project's `.claude/settings.local.json`. Keep every other gateway setting, then restart Claude Code. The project talks to `api.anthropic.com` directly and Remote Control becomes available.

That project has no gateway models after the restart: gateway rows disappear from `/model` and typed gateway ids do not work either. A manually exported `ANTHROPIC_BASE_URL` still wins over the file edit, so remove that environment variable before restarting if the project remains wired.

The generated [Model Gateway reference](../../reference/model-gateway/) records the agent-facing commands and configuration details used by the skill.
