# Model Gateway

Model Gateway adds ChatGPT/Codex, Grok and GitHub Copilot subscription models to Claude Code. Claude Code v2.1.129+ can show those gateway models in its `/model` picker. It keeps normal Claude models on Anthropic and routes only the selected gateway models through your subscription.

[Setup guide](https://poindexter12.github.io/loadout/getting-started/model-gateway/) · [Generated reference](https://poindexter12.github.io/loadout/reference/model-gateway/) · [Loadout marketplace](../../README.md)

## Install

Run these in Claude Code:

```text
/plugin marketplace add poindexter12/loadout
/plugin install model-gateway@loadout --scope project
```

Any install scope works: user, project, or local. User scope makes the plugin available in every project, while project and local scopes keep it out of repositories that did not opt in.

Reload the plugin, then start the Model Gateway skill:

> Set up Model Gateway for me.

The skill runs `setup`, which installs and starts the local gateway, checks the Codex account pinned for this Claude Code config tree, writes the current project's `.claude/settings.local.json`, and confirms the project wiring. If that project already sets `ANTHROPIC_BASE_URL` to something other than Anthropic or this gateway, setup leaves it alone and prints a notice; run `env --write-project` to override it deliberately. If setup says no Codex account is pinned, pin one (below), then let Claude run `setup` again to finish the wiring and confirmation. The bundled `env --write-user` command enables machine-wide wiring, while `env --write-project` wires one project.

## Codex account

Codex models are called directly at the ChatGPT Codex backend with a Codex CLI login pinned to each Claude Code config tree, so work and personal trees never share an account. Once per tree:

```bash
CODEX_HOME=~/.<account>/codex codex login                          # browser sign-in with the account this tree should use
model-gateway codex-account set --codex-home ~/.<account>/codex    # pins it and prints the email and account id
```

`setup`, `doctor` and the refusal message print the exact commands for the tree you are in. `~/.codex` is refused: any unconfigured Codex CLI writes there, so its login cannot prove which account it is. The gateway checks on every token load and refresh that the login is still the pinned account, and refuses Codex requests (HTTP 401, naming both identities) rather than use another one. `codex-account show` and `doctor` print the pinned identity and whether the live login matches. New Codex models appear once the Codex CLI refreshes that home's `models_cache.json`: run `CODEX_HOME=<dir> codex` once, then restart Claude Code.

Earlier versions ran claude-code-proxy with one ChatGPT login shared by every tree. That path and `CODEX_GATEWAY_CODEX_BACKEND` are gone. `setup`, `ensure` and `stop` stop a claude-code-proxy this tree's old gateway started (identified by its pid record and this tree's own binary, never by port) and delete `$CLAUDE_CONFIG_DIR/model-gateway/bin/claude-code-proxy*`. They leave `~/.config/claude-code-proxy` alone, because another tool's claude-code-proxy may still use that login.

After the project wiring is confirmed, fully restart the Claude Code process for that same project. A plugin reload alone does not reload the model picker or settings from the new process. Select a gateway model only after that restart.

## GitHub Copilot account

Copilot is optional. **Caveat:** GitHub has no official route for third-party Copilot clients. The gateway signs in with VS Code's shared OAuth client id and sends VS Code Copilot Chat headers, as LiteLLM, opencode and zed do, so you carry the account-policy risk. Think twice before using a work seat, where your employer's Copilot policy applies.

Each Claude Code config tree pins its own GitHub login, so work and personal trees never share a seat. Once per tree:

```bash
model-gateway copilot-account login    # prints a URL and code; sign in with the account this tree should use
```

It pins the GitHub account that signed in, saves its token under `$CLAUDE_CONFIG_DIR/model-gateway/` (never printed), and fetches its model list. A pinned tree refuses to sign in as another account, naming both logins; `copilot-account login --replace` re-pins it deliberately. `copilot-account show` prints the pinned login, whether a token is saved, and the seat; `copilot-account logout` removes the token and pin; `copilot-models refresh` re-fetches the model list; `doctor` prints one `copilot:` line (`<login> (<seat>), N models`, `not logged in`, or `pin mismatch`); when models are hidden for their window, that line and the `copilot-models refresh` output add `K hidden (context window under the 200000-token client window): <id> (<window>), ...`. The gateway never uses Copilot CLI, `gh`, VS Code or keychain credentials.

Copilot models are `copilot-<upstream id>`, for example `copilot-gpt-5`, and show in `/model` with the other gateway rows after a full restart. The list is your seat's, and models awaiting a Copilot policy opt-in are hidden. Models with a context window under 200k (or none reported), such as `gpt-3.5-turbo`, `gpt-4`, `gpt-4o` and `gpt-4.1`, are also kept in `copilot-models.json` but not listed: Claude Code gives them a 200k window and compacts near 167k, so a long session would overflow the model first, and the gateway cannot set a smaller window per model. Typing one, such as `/model copilot-gpt-4o`, still routes; keep that session short or run `/compact` yourself. A Copilot model gets the `[1m]` alias only when its window is 1M or more. One between 200k and 1M, such as a 264k, 328k or 400k model, keeps the plain id, so Claude Code gives it a 200k window and compacts near 167k, below the model's real window. With `[1m]` Claude Code would assume 1M and, without an `autoCompactWindow` cap, let the session overflow the model first. If you saved a `[1m]` Copilot id before this rule, select the plain id again. Every `copilot-*` request uses Copilot quota, including Claude models reached through Copilot, not your Claude subscription.

## Use a model

In Claude Code v2.1.129+, open `/model` and choose a row labeled `From gateway`. Claude Code only refetches gateway discovery
with an API-key credential. Model Gateway writes its discovery cache for OAuth subscriptions, and
new rows appear after a full Claude Code restart. `/reload-plugins` does not reload the picker cache.

- `lib/runtime.js`'s `MODEL_WINDOW_POLICY` is the authority for every gateway picker row. GPT-5.6 Sol, Terra, Luna, and GPT-6 Astra are measured at 920,012 accepted and 935,012 refused on 2026-09-05, so the gateway advertises 920k. Other Codex rows use the window the pinned login's `models_cache.json` records, or the table's explicit unmeasured 920k default when it records none.
- A Codex row above Claude Code's 200k unknown-model window gets a `[1m]` picker alias, because its sentry compacts before the backend window. Any other row, Grok and Copilot included, needs a backend window of at least 1M for `[1m]`. Grok 4.5 has a 500k window and no sentry, so it is `claude-grok-4.5`: a 200k client window that compacts near 167k. A saved `claude-grok-4.5[1m]` still routes, and a Grok context-overflow error comes back as a 413 "prompt is too long" so Claude Code compacts and retries. That alias gives Claude Code a 1M client window, but a lower explicit `autoCompactWindow` still wins. The optional `325000` setting is a cap, and with that cap the client compacts around `292000`. The alias is removed before forwarding to Codex or Grok, and it does not promise a 1M backend input limit. Use `/context` to inspect the selected model and effective cap.
- Claude models keep using Anthropic normally.

## Name your own shortcuts

You can give any advertised gateway model a name of your own and then use that name:

```bash
model-gateway alias set fast claude-gpt-6-astra[1m]   # stored as claude-gpt-6-astra
model-gateway alias list
model-gateway alias rm fast
```

The names are this Claude Code config tree's own, in `$CLAUDE_CONFIG_DIR/model-gateway/model-profiles.json`. Each one becomes a `/model` row next to the model it names, labeled `fast → GPT-6-astra (Codex)`, with the same context window. It takes the `[1m]` suffix only when the model it names has it, so a shortcut never claims a bigger client window than its target. `/model fast` works as soon as the shortcut is saved; the picker's list needs a full Claude Code restart, like every other row.

A name has to match `^[a-z0-9][a-z0-9._-]{0,31}$`. `alias set` refuses one of Claude Code's own names (`opus`, `sonnet`, `haiku`, `fable`, `best`, `default`, `opusplan`), because Claude Code resolves those itself and the request would never reach the gateway; it refuses a name that is already an advertised gateway id or one of this tree's effective Claude pins (`model-gateway pin`), which would otherwise capture every request Claude Code makes for that pin; and it refuses a target the gateway does not advertise right now, so the shim has to be running. If a model later leaves the list, for example when a Copilot seat changes, its shortcuts stop being advertised and a request for one is refused by name instead of quietly going to Anthropic. `alias list` and `doctor`'s `model shortcuts:` line both flag that. Shortcuts are deliberately left out of `catalog.json`: Sidequest pins catalog slugs in its route table, and a name you invented in one tree is not a route another tree could resolve.

## Give one project a shorter model list

A *profile* is a named filter over this tree's roster, with shortcuts of its own, that one project selects:

```bash
model-gateway profile set web --allow 'copilot-*' --deny '*grok*'
model-gateway profile alias web fast copilot-claude-sonnet-4.5
model-gateway profile list
cd ~/code/web-app && model-gateway env --write-project --profile web
model-gateway profile rm web
```

Patterns are simple `*` globs over bare model ids (a trailing `[1m]` is stripped before matching, so you never write it). `deny` wins over `allow`, and no `allow` at all means everything, so a profile that only denies is the short way to drop one family. A profile shortcut overrides a tree shortcut of the same name, for the projects that select that profile only.

`env --write-project --profile <name>` writes an `x-model-gateway-profile: <name>` line into that project's `ANTHROPIC_CUSTOM_HEADERS` in `.claude/settings.local.json`, which is how Claude Code tells the gateway which project a request came from. That key is yours too: the write keeps every other header line, and `env --remove` (or a `env --write-project` with no `--profile`, which unselects) takes out only our line, deleting the key when nothing else is left in it. A profile name that does not exist is refused, naming `profile list`. Restart Claude Code for a selection to apply.

**The filter hides rows and nothing more.** A model a profile hides still routes when its id is typed, exactly as a Copilot row below the window floor does. It is a shorter picker, not a security boundary, and nothing about the account, the quota or the backend changes. Under an OAuth login the `/model` picker reads the tree-wide discovery cache (`$CLAUDE_CONFIG_DIR/cache/gateway-models.json`), which carries the whole roster and this tree's shortcuts and is never filtered per project; the per-project filter applies to the live `GET /v1/models` answer. `doctor` prints each profile, the one each wired project selects, and warns about a selection naming a profile this tree no longer defines (those sessions get the full list).

The plugin keeps the gateway running. The supervisor runs only the shim. `startAll` (the routine behind `ensure`, `setup`, and SessionStart) applies that same three-probe patience before deciding the shim itself is down, so a single bad `/healthz` check can no longer send a healthy supervisor a SIGTERM. Startup, stop, supervisor replacement, drain, and worker restart require confirmed shim listener ownership before changing processes or sending control requests. A bound port with an unavailable PID or inconclusive process inspection is left untouched, not treated as free. Retry `ensure` or `stop` after process inspection becomes available; do not kill an unidentified listener to clear the port. Recovery retries unknown ownership automatically after backoff. A newer Model Gateway cache version can replace a confirmed older sibling from the same marketplace and plugin name. An older session leaves a newer shim running and tells you to reload plugins or restart Claude Code. A different marketplace, plugin name, or non-cache install stays foreign; manage it through its own install. Account-specific state and sockets remain separate. Sidequest can select gateway models automatically when both plugins are installed.

Two `ensure` invocations can start close together — two sessions starting back to back, for example. `ensure` claims an exclusive lockfile (`$CLAUDE_CONFIG_DIR/model-gateway/ensure.lock`) before it decides whether recovery is needed; a second, concurrent `ensure` waits briefly for the first to finish and reports that invocation's actual outcome instead of independently observing the same symptom and starting its own recovery. A lock left behind by a process that is no longer alive is reclaimed rather than blocked on forever, and so is a lock older than an absolute age cap, whatever its recorded pid reports — a dead holder whose pid has been recycled onto an unrelated live process therefore cannot deadlock recovery. Releasing frees only a lock the releasing process still holds, so a holder that was reclaimed from cannot delete its successor's lock. This closes a 2026-09-14 incident where two concurrent `ensure` processes each decided, on a single bad probe, that a supervisor which had been healthy for 16 hours needed to be torn down.

On Windows, startup uses WMI to launch the supervisor outside the calling terminal or hook's process tree and Job Object. Closing or timing out that caller therefore leaves the shared gateway running. Startup preserves the caller's environment, hides the launcher window, and reports a launch failure instead of falling back to a process that can be killed with the hook.

Model Gateway registers one SessionStart hook, and it returns at once. It hands the registry breadcrumb and `ensure --quiet` to a single detached background process, and skips that while another `ensure` holds its lock. The background `ensure` still stops waiting for a new supervisor after 12 seconds and leaves it starting. What Claude is told at session start is the status the previous check recorded for this project, marked with its check time. A status recorded by a different plugin version, or taken before the project's `.claude/settings.local.json` or `.claude/settings.json` or the config dir's `settings.json` last changed, is not repeated; Claude gets one line saying a fresh check is running instead. A project with no current recorded status falls back to `ensure.lastResult.json`, and only when that was a failure or "not set up". Run `ensure` for a current answer. Claude tells you to retry a Codex model in a few seconds if the gateway is not ready yet.

## Local gateway records

The shim writes request-route metadata to `$CLAUDE_CONFIG_DIR/model-gateway/logs/request-routes.jsonl` (the active config dir, default `~/.claude`) by default. Each JSONL record contains the time, backend, model, request path, and, when available, route, effort, session, agent, parent-agent, dispatch-marker length, and session-source fields. Successful Codex calls are logged with `status`, `latencyMs`, and `accountEmail` as well. Account ids and tokens are never written. It does not write request bodies, prompts, messages, tools, authentication, or arbitrary headers. Set `CODEX_GATEWAY_REQUEST_LOG=0` before the shim starts, then restart the shim through the normal setup or ensure path, to disable this route log. The setting is read by the shim process at startup, not by `/reload-plugins` in an already-running process. The path can be changed with `CODEX_GATEWAY_REQUEST_LOG_PATH`.

For each session, usage observability also keeps a small high-water file under `$CLAUDE_CONFIG_DIR/model-gateway/request-body/`. The filename is derived from the session id. The JSON contains only the largest forwarded request-body byte count seen for that session and its observation time. It does not contain the request body. The gateway does not promise a retention period for either record; manage or delete local files according to your own policy.

When the gateway disappears or restarts, ask Claude to run `doctor`. It names the lifecycle evidence at `$CLAUDE_CONFIG_DIR/model-gateway/logs/lifecycle.jsonl` and distinguishes an observed supervisor or worker exit from no exit evidence. The bounded records identify PIDs, orderly setup/stop/restart requests, signals, and recovery outcomes. A force-killed supervisor or OS termination can leave no final record, so a missing exit entry does not prove an orderly shutdown.

If you disable the plugin or stop the gateway, any project still wired to it fails every API call with ECONNREFUSED. `doctor` checks each project in `$CLAUDE_CONFIG_DIR/model-gateway/wired-projects.json`, WARNs about the ones whose settings still point at the shim port while the plugin is disabled in the active tree or the shim is not listening, and prints each one's exact project-scoped `env --remove` command. It never unwires anything itself. It also reports registry entries whose project directory is gone or whose settings no longer point at the gateway, and removes those entries only when you pass `doctor --prune-wired-projects`. `wired-projects` prints the same report on its own, and `update-loadout` runs it when it skips a disabled gateway.

Doctor also prints a model-window table for Codex, Grok, live Antigravity Gemini rows, and native Claude pins: backend and picker ids,
backend and advertised windows, Claude Code's client window and compaction point, sentry mode and trigger,
and the measurement date. It compares the live shim ids with the installed policy when those ids are
available, but a `PASS` does not prove that every supported model is present. If a Codex model is
missing from `/model`, the pinned login's `models_cache.json` does not list it yet: run
`CODEX_HOME=<dir> codex` once, then fully restart Claude Code.
Do not use `models.json` to work around a missing Codex row.
A `FAIL` naming missing or extra ids means the running shim is stale even if its version matches. Have
Claude restart it through the normal `ensure` or `setup` path, then restart Claude Code sessions so the
picker re-discovers the rows.

Running this plugin's test suite uses its own gateway home and never touches the installed gateway. If Codex sessions dropped while you tested in an earlier version, that was a supervisor cleanup bug fixed in this version. Cleanup kills recorded PIDs only when the live command still identifies this install and the record matches its command or start time. A stale record is deleted without stopping its reused PID; `doctor` reports `stale pid file guardian: PID <pid> is now <command>` so you can see why. The serving supervisor limits each ownership probe with `CODEX_GATEWAY_PROBE_TIMEOUT_MS` (2 seconds by default). On macOS the probe asks `netstat -anv -p tcp` first, which names the listener's owner in milliseconds, and only falls back to `lsof` when netstat has no answer; on a loaded Mac `lsof` alone can take longer than the whole budget. When it cannot prove an owner before that limit, it records `owner-unknown`, refuses to kill the listener, and retries recovery on its next tick. The supervisor owns those probe children too: it kills their tree and waits for them to close before shutdown, so they cannot hold a fixture home open. A confirmed foreign owner is refused too.

## Claude model pins

Pins follow the installed Claude CLI's resolved alias. Pin detection runs an isolated local probe that disables Claude Code's nonessential network traffic while preserving proxy observation and bypassing the local endpoint. If one alias probe misses, that alias uses its shipped known-good pin and is marked stale so the next refresh probes it again automatically.

Already-wired projects need `model-gateway env --write-project` (or update-loadout), then a new Claude Code session, to pick up a changed pin.

## If something stops working

Tell Claude what happened, for example:

> My gateway models disappeared from `/model`. Diagnose and fix it.

> Codex models fail, but Claude models still work. Repair Model Gateway.

Claude checks authentication, local processes, ports, model discovery, updates, and settings precedence through the bundled skill. The bundled skill runs the gateway's internal commands.

Authentication recovery and picker recovery have different boundaries. If the Codex login is missing or expired, log in again with the pinned account (`CODEX_HOME=<dir> codex login`); the gateway reads that login on every request, so the current Claude Code process keeps working without a restart. If settings, discovery cache, plugin files, or model rows changed, fully restart the Claude Code process for the affected project. `/reload-plugins` alone does not refresh the picker.

## Remote Control

Remote Control gives each project two choices.

### Use RC-compatibility mode

RC-compatibility keeps Model Gateway routed for the project. It maps `api.anthropic.com` to loopback in the hosts file and needs the gateway shim to bind port 80. Gateway rows disappear from `/model`, but only in RC-compatibility mode, explicit gateway ids such as `/model claude-gpt-5.6-terra[1m]` still work.

Ask Claude to enable, disable, or diagnose RC-compatibility. Its read-only diagnosis checks port 80 before any hosts-file change. If another process already holds the port, RC-compatibility cannot start until that process releases it. Docker Desktop is a common holder and is named in the refusal.

### Turn the gateway off for this project

To get Remote Control without RC-compatibility, remove only `ANTHROPIC_BASE_URL` from the `env` object in that project's `.claude/settings.local.json`. Keep every other gateway setting, then restart Claude Code. The project talks to `api.anthropic.com` directly and Remote Control becomes available.

That project has no gateway models after the restart: gateway rows disappear from `/model` and typed gateway ids do not work either. A manually exported `ANTHROPIC_BASE_URL` still wins over the file edit, so remove that environment variable before restarting if the project remains wired.

## Disabling the plugin

When `enabledPlugins` sets `"model-gateway@loadout": false` for a Claude Code tree, `setup` (and so update-loadout) and `ensure` leave the gateway alone there: nothing is downloaded, started, or wired. Separately, the gateway never overwrites a `/model` picker cache (`cache/gateway-models.json`) that another gateway wrote. It reads the same settings Claude Code does, project-local first, then project, then the active config dir's user settings, and only an explicit `false` counts. It names any recorded project still wired through the gateway, since those sessions cannot reach the API while it is off; run `env --remove` from each one. Disabling does not stop a gateway that is already running: run `stop` for that.

## License

MIT
