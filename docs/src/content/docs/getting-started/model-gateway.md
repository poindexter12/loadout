---
title: Model Gateway
description: Add ChatGPT/Codex, Grok and GitHub Copilot subscription models, and Antigravity Gemini models, to Claude Code.
---

Model Gateway adds subscription-backed GPT, Grok and GitHub Copilot models, and Antigravity-backed Gemini models, to Claude Code. Claude Code v2.1.129+ can show those gateway models in its `/model` picker. Claude models keep using Anthropic normally.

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

Codex models are served directly by the ChatGPT Codex backend (`https://chatgpt.com/backend-api/codex/responses`), using a Codex CLI login that you pin to each Claude Code config tree. Model Gateway no longer uses claude-code-proxy, and there is no separate ChatGPT login for the gateway. Each tree pins exactly one Codex login, so a work tree and a personal tree never use each other's account.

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

### Upgrading from a proxy-based install

Older versions downloaded claude-code-proxy into `$CLAUDE_CONFIG_DIR/model-gateway/bin/` and ran it next to the shim. The proxy and its `CODEX_GATEWAY_CODEX_BACKEND=proxy` switch are gone. The first `setup` (which the updater runs) or `ensure` after updating stops the proxy that tree's old gateway started, removes the downloaded binary and its leftovers (`proxy-serving-version.txt`, `codex-upstream-blocked.json`, `logs/proxy.log`), and prints what it removed. It finds that proxy only through the gateway's own pid record and binary path, never by port, so a claude-code-proxy run by another tool keeps running. `~/.config/claude-code-proxy/` is claude-code-proxy's own login and is left alone; `setup` says so. Delete it yourself if nothing else uses it.

## Connect GitHub Copilot

Copilot is optional. Skip this section unless you want the models your GitHub Copilot seat offers.

:::caution[Copilot has no official route for third-party clients]
GitHub does not offer an authorized way for a tool like Model Gateway to use a Copilot seat. The gateway signs in with VS Code's shared OAuth client id and sends VS Code Copilot Chat headers on every request. LiteLLM, opencode and zed reach Copilot the same way. GitHub could treat that as a breach of its terms or of your organization's Copilot policy, and the account-policy risk is yours. Weigh it with particular care for a work seat, where your employer's policy and audit logs apply.
:::

Each Claude Code config tree pins its own GitHub login, the same way each tree pins its own Codex login. Sign in once per tree, from a session running in that tree:

```bash
model-gateway copilot-account login
```

It prints `Open <url> and enter <code>`. Open the URL, enter the code, and approve the sign-in with the GitHub account this tree should use. The command then prints `Pinned this tree to GitHub account <login>`, fetches that account's Copilot model list, and refreshes the catalog. Check the login it names. The GitHub token is saved only in `$CLAUDE_CONFIG_DIR/model-gateway/copilot/github-token.json` (mode 0600) and is never printed. The pin is `$CLAUDE_CONFIG_DIR/model-gateway/copilot-account.json`. The gateway never reads credentials from the Copilot CLI, `gh`, VS Code or the system keychain.

Your work tree (for example `~/.iarx`) and your personal tree (for example `~/.poindexter`) therefore each hold their own GitHub login, and a request from one tree can never use the other tree's seat. Every time the gateway exchanges the saved token for a Copilot session, it first checks with GitHub that the token still belongs to the pinned login and user id. If it does not, Copilot requests are refused rather than sent with another account. A `copilot-*` request in a tree with no usable login is refused the same way: it fails with an authentication error naming `model-gateway copilot-account login`, and it is never sent to Anthropic instead.

Once a tree is pinned, `copilot-account login` refuses to sign in as a different GitHub account. The refusal names the pinned login and the one that signed in, discards the new token, and leaves the pin unchanged. It also refuses when the existing pin file cannot be read, because then nobody can confirm the account. Signing in again as the pinned account is always allowed, which is how you renew a revoked or expired token. To move a tree to another account on purpose, run:

```bash
model-gateway copilot-account login --replace
```

The other commands:

- `model-gateway copilot-account show` prints the pinned login (`copilot account: <login>`), the host, whether a GitHub token is saved (`github token: present` or `missing`), the pin file, and the seat (`seat: individual`, `business`, `enterprise`, or `none`). Looking up the seat exchanges the saved token with GitHub, with an 8 second limit. `show --offline` skips that lookup. It exits non-zero when the seat is `none`, `unknown`, or refused.
- `model-gateway copilot-account logout` removes this tree's GitHub token and pin. Copilot models are unavailable in that tree until you log in again.
- `model-gateway copilot-models refresh` fetches the pinned account's model list again, saves it to `$CLAUDE_CONFIG_DIR/model-gateway/copilot-models.json`, and refreshes the catalog. Run it when GitHub adds a model or your organization changes its Copilot policy.
- `doctor` prints one Copilot line: `copilot: <login> (<seat>), N models` when the tree is pinned and working, `copilot: not logged in` when it is not pinned (with a reason in parentheses when a pin exists but has no usable token), or `copilot: pin mismatch (...)` when the saved model list or the token belongs to a different account than the pin. For a cache mismatch the line names the `copilot-models refresh` command that fixes it. `doctor` never starts a sign-in, and the Copilot line never changes its exit code.
- The catalog that Sidequest dispatch reads (`catalog.json`) is rebuilt from the gateway's current model list each time it is written, so it lists the same Copilot models that `/model` shows. If it falls behind, for example because it was written by an older gateway version, the `catalog:` line in `doctor` says `OUT OF DATE`, names the missing models, and gives the `catalog --refresh` command that rewrites the file.

### Copilot model ids

Copilot models use the id `copilot-<upstream id>`, where the upstream id is the one GitHub's model list gives, for example `copilot-gpt-5` or `copilot-claude-sonnet-4.5`. They appear in `/model` with the other gateway rows, labeled `Copilot · <model name>`, after a full Claude Code restart, and you can also type one, such as `/model copilot-gpt-5`. A model gets the `[1m]` alias only when its window is 1M or more, for example a 1M Gemini model. That differs from the Codex and Grok rows, which get `[1m]` above 200k. The list comes from your seat, so it changes with your plan and your organization's policy. A model that needs a Copilot policy opt-in is kept in `copilot-models.json` but is not listed, and becomes available after the opt-in and a `copilot-models refresh`. If the saved list was fetched for a different login than the one now pinned, no Copilot models are listed until you refresh.

Models with a context window under 200k are not listed either. Older seat models such as `gpt-3.5-turbo` (16k), `gpt-4` (32k), `gpt-4o` and `gpt-4.1` (128k) fall in this group. Claude Code gives a gateway id without `[1m]` a 200k window and compacts about 33k below that, and the gateway cannot set a smaller window for one model. A long session on one of these models would therefore hit the model's real limit and fail before Claude Code compacted. Hidden models stay in `copilot-models.json`, and the `copilot:` line in `doctor` and the `copilot-models refresh` output name each one with its window. If you type a hidden model's id yourself, for example `/model copilot-gpt-4o`, the request is still routed, but keep the session short or run `/compact` yourself.

Models with a window between 200k and 1M, such as 264k, 328k or 400k models like `copilot-gpt-5.4` or `copilot-claude-opus-5.5`, are listed without `[1m]`. Claude Code gives the plain id a 200k window and compacts about 33k below it, which is below the model's real window. With `[1m]` it would assume a 1M window and, unless an `autoCompactWindow` cap is set, keep the session growing past the model's real limit, which Copilot rejects. Codex rows do not have this problem because the gateway compacts them before their backend limit; Copilot has no such check. If you saved a `[1m]` Copilot id before this change, for example `copilot-gpt-5.4[1m]`, it still routes, but select the plain id again so Claude Code uses the smaller window.

Every `copilot-*` request uses your Copilot quota, including Claude models reached through Copilot. `copilot-claude-sonnet-4.5` counts against your Copilot premium requests, not your Claude subscription. To use your Claude subscription, pick the plain Claude model instead.

## Pick a model

In Claude Code v2.1.129+, open `/model` and choose a row labeled `From gateway`. Claude Code only refetches gateway discovery
with an API-key credential. Model Gateway writes its discovery cache for OAuth subscriptions, and
new rows appear after a full Claude Code restart. `/reload-plugins` does not reload the picker cache.

- `claude-gpt-*[1m]` uses the ChatGPT/Codex subscription pinned for this config tree. The rows are the models in that login's `models_cache.json`, each with a `-fast` variant (the `priority` service tier). GPT-6 Astra and GPT-6.1 Sol also get an `-ultrafast` variant (the `ultrafast` tier). Those are the only two models on the gateway's ultrafast allowlist, and the gateway refuses `-ultrafast` on any other model with a 400. Codex does not report back whether it honoured the requested tier. `MODEL_WINDOW_POLICY` in Model Gateway's runtime is the authority for every gateway picker row. GPT-5.6 Sol, Terra, Luna, and GPT-6 Astra are measured rows. Other Codex rows use the window `models_cache.json` records for them, or the policy's explicit unmeasured 920k default when it records none.
- A `[1m]` alias gives Claude Code a 1M client window, but a lower explicit `autoCompactWindow` still wins. The optional `325000` setting is a cap, and with that cap the client compacts around `292000`. The alias is removed before forwarding to the backend and does not promise a 1M backend input limit. Use `/context` to inspect the selected model and effective cap.
- `claude-grok-4.5` uses your Grok subscription and is advertised only while the Grok CLI is installed and signed in. Without that sign-in the row is withheld from `/model` rather than shown as a row whose every request fails. Sign in with `grok`, then restart Claude Code to pick the row up. Its backend window is 500k, so it has no `[1m]` alias: Claude Code gives it a 200k client window and compacts around 167k, before Grok's limit. If a session does reach Grok's limit, the gateway returns a "prompt is too long" error and Claude Code compacts and retries. An older `claude-grok-4.5[1m]` selection still works, but it keeps the 1M client window, so pick `claude-grok-4.5` again in `/model`.
- `claude-gemini-*` routes to a local `antigravity-claude-proxy`, which speaks the Anthropic Messages API natively and signs in with a Google account — Model Gateway does not install or log into it for you. Install it from its project page, [antigravity-claude-proxy on GitHub](https://github.com/badrisnarayanan/antigravity-claude-proxy) (also published on npm), run it, and add an account with `antigravity-claude-proxy accounts add`. The rows are live-only: the gateway advertises whatever the proxy's `/v1/models` answers with, and while the proxy is down every Gemini row is withheld from `/model` rather than shown as a row whose every request fails. The gateway probes the proxy at `http://127.0.0.1:18766`; set `CODEX_GATEWAY_ANTIGRAVITY_ENDPOINT` if yours listens elsewhere. With the proxy up, restart Claude Code to pick the rows up. `doctor`'s model-window table includes the live Gemini rows, and its readiness report has no local credential probe for Antigravity — the proxy checks the Google login per request.
- `copilot-*` uses the GitHub Copilot seat pinned for this config tree, and only that seat. See [Connect GitHub Copilot](#connect-github-copilot) for the login, the ids, and the quota they draw on.
- Claude models keep using Anthropic.

Sidequest can select these models automatically when both plugins are installed.

### Name your own shortcuts

Gateway model ids are long. You can give any model the gateway advertises a short name of your own and then use that name in `/model` or on the command line:

```bash
model-gateway alias set fast claude-gpt-6-astra[1m]
model-gateway alias set review copilot-claude-sonnet-4.5
model-gateway alias list
model-gateway alias rm fast
```

`/model fast` and `claude --model fast` then run GPT-6 Astra. The names belong to this Claude Code config tree, so a work tree and a personal tree keep their own; they are stored in `$CLAUDE_CONFIG_DIR/model-gateway/model-profiles.json`.

Each shortcut becomes its own `/model` row, labeled `fast → GPT-6-astra (Codex)` and showing the same context window as the model it names. It carries the `[1m]` suffix only when the model it names carries it, so a shortcut can never claim a larger client window than the model behind it. Typing the name works as soon as you save it; the picker's list, like every other row, appears after a full Claude Code restart.

A few names are refused, each with the reason:

- Claude Code's own names (`opus`, `sonnet`, `haiku`, `fable`, `best`, `default`, `opusplan`). Claude Code resolves those against its own model list, so a request for one never reaches the gateway and the shortcut would look saved while doing nothing.
- A name that is already an advertised gateway id, or the `claude-codex-auto` dispatch id. A shortcut never shadows a real model.
- A name equal to one of this tree's effective Claude pins, such as `claude-opus-5` (see `model-gateway pin`). Claude Code asks for the pin by its id whenever you pick opus, sonnet or fable, so a shortcut of that name would quietly reroute every one of those requests.
- Anything outside `^[a-z0-9][a-z0-9._-]{0,31}$`. In particular a `+` cannot be used, because Claude Code strips it in its own window lookup, and square brackets belong to the `[1m]` marker.
- A target the gateway does not advertise right now. `alias set` checks the target against the running shim's model list, so the gateway has to be up when you add one.

If a model later leaves the list, for example when a Copilot seat or a Codex model cache changes, its shortcuts stop being advertised and a request for one is refused by name, saying which shortcut, which model is missing, and to run `alias list`. It is never sent to Anthropic instead. `alias list` marks those shortcuts `MISSING`, and `doctor`'s `model shortcuts:` line warns about them.

Shortcuts stay out of `catalog.json`, the file Sidequest dispatch reads. Sidequest pins catalog slugs in its route table, and a name you invented in one tree is not a route any other tree could resolve, so board tickets keep using the real model ids.

### Give one project a shorter model list

The shortcuts above are the whole tree's. A **profile** is the per-project half: a named filter over the roster, with shortcuts of its own, that one project selects.

```bash
model-gateway profile set web --allow 'copilot-*' --deny '*grok*'
model-gateway profile alias web fast copilot-claude-sonnet-4.5
model-gateway profile list

cd ~/code/web-app
model-gateway env --write-project --profile web
```

After a Claude Code restart, that project's `/model` shows the Copilot rows, no Grok row, and `fast` pointing at Copilot's Sonnet. Every other project keeps the full list and the tree's own `fast`.

Patterns are simple `*` globs over bare model ids, so `copilot-*` covers a row whether or not it carries the `[1m]` marker, and you never write the marker in a pattern. `deny` wins over `allow`, and leaving `allow` out means everything, so `profile set lean --deny '*grok*'` is the short way to drop one family. A profile shortcut overrides a tree shortcut of the same name for the projects that select that profile, and leaves it alone everywhere else.

Selecting a profile writes one line, `x-model-gateway-profile: web`, into that project's `ANTHROPIC_CUSTOM_HEADERS` in `.claude/settings.local.json`. That is how Claude Code tells the gateway which project a request came from; it sends nothing else that identifies one. The key is yours as well, so the write keeps every other header line in it, and removing the selection, with `model-gateway env --remove` or a plain `model-gateway env --write-project`, takes out only that one line and deletes the key only when nothing else is left in it. A profile name the tree does not define is refused and points you at `profile list`.

:::caution[A profile hides rows. It does not block a model.]
A model a profile hides is missing from `/model`, and still runs if someone types its id, exactly like a Copilot row below the window floor. It is a shorter picker, not a security boundary, and it changes nothing about accounts, quota or which backend a request reaches. If you need a model to be unreachable, do not add it to the gateway at all.
:::

One more limit worth knowing: if you are signed in to Claude Code with an OAuth login rather than an API key, the `/model` picker reads the gateway's discovery cache (`$CLAUDE_CONFIG_DIR/cache/gateway-models.json`) instead of asking the gateway each time. That cache is one file for the whole config tree, so it carries the complete roster and the tree's shortcuts and is not filtered per project; the per-project filter applies to the live model list. `model-gateway doctor` prints each profile, the profile each wired project selects, and warns when a project selects a profile the tree no longer defines, because those sessions quietly get the full list back.

Reasoning effort travels on the request body as `output_config.effort`. A request naming a published gateway id already says which model it wants, so that body field is all the gateway needs: it is forwarded as the effort for the request, and leaving it out means the backend's own default rather than an error. Effort is passed through as given and never clamped. Only the virtual `claude-codex-auto` row is different — it names no model, so a Sidequest dispatch through it still has to carry Sidequest's route marker to say which one it meant. If a dispatch sends both, the marker's effort wins, so an older Sidequest pinned to the marker cannot have its effort changed silently.

## Daily use

There are no routine Model Gateway commands to remember. The supervisor runs only the shim. Startup, stop, supervisor replacement, drain, and worker restart leave a bound shim listener untouched unless its ownership is confirmed. If the PID or process inspection is unavailable, retry `ensure` or `stop` after inspection is available; do not kill an unidentified listener. A confirmed foreign install is never stopped; manage it through its own install. Confirmed older cache siblings from the same marketplace can be replaced, while an older session leaves a newer shim running and asks you to reload plugins or restart Claude Code. Account-specific state and socket paths remain separate. Claude handles setup, updates, authentication checks, model discovery, and settings repair through the skill.

Model Gateway's SessionStart hook does not hold up the session. It is one quick node process that hands the registry breadcrumb and `ensure --quiet` to a single detached background process, then returns. That background `ensure` still launches a missing supervisor outside any hook's process tree and still gives up waiting after 12 seconds, so it always exits on its own. While one session's `ensure` is still running, other sessions starting at the same time skip launching another.

Because the check now runs in the background, what Claude is told at session start comes from the previous check for that project: the hook replays the status `ensure` recorded last time (for example "not wired" or "not signed in"), labelled with when it was taken. A recorded status is dropped when it was written by a different plugin version, or when the project's `.claude/settings.local.json` or `.claude/settings.json`, or the config dir's `settings.json`, changed after it was taken: wiring a project and then starting a new session no longer shows the old "not wired" warning. Claude gets a one-line note that a fresh check is running instead, and `model-gateway doctor` shows the current state. A project with no current recorded status yet gets the last `ensure` outcome for the account, if it was a failure or "not set up". If the gateway is still starting, Claude asks you to retry the Codex model in a few seconds.

Two sessions (or any two `ensure` calls) can start close together. `ensure` claims an exclusive lockfile before it decides recovery is needed, so only one of an overlapping pair ever independently observes a symptom and starts recovery; the other waits briefly and reports that first invocation's actual outcome instead of racing it. A lock left behind by a process that is no longer alive is reclaimed rather than blocked on forever, as is a lock older than an absolute age cap, whatever its recorded pid reports — so a dead holder whose pid has since been recycled onto an unrelated live process cannot leave recovery deadlocked. `ensure` also now tolerates a single bad health probe rather than treating it as proof the gateway is down.

Each account tree's gateway listens on a port derived from its config dir: 18764 for the default `~/.claude`, and a stable even port in 20000-27999 for any other tree. A config dir counts as the default tree when it is physically `~/.claude` under either `$HOME` or your login (passwd) home, so a process that overrides `HOME` but inherits `CLAUDE_CONFIG_DIR` derives the same ports as every other session on that account. If two callers sharing one config dir still derive different ports (for example, one has `CODEX_GATEWAY_PORT` set and the other does not), the second one no longer stops the first one's healthy gateway to start its own. It leaves the running gateway alone, starts nothing, and prints a `model-gateway: WARNING: port mismatch` line naming both ports, its `HOME` and its config dir. Fix that caller by removing its `HOME` override or setting `CODEX_GATEWAY_PORT` to the port in the warning. Every `ensure` record in `lifecycle.jsonl` names the caller's `HOME`, config dir, derived ports and parent process, so a mismatch can be traced to whoever started it. The cleanup of leftover gateway processes that startup and recovery run never stops a recorded gateway that is still answering its health check; an explicit `stop` still stops it.

When the gateway disappears or restarts, ask Claude to run `doctor`. It names `$CLAUDE_CONFIG_DIR/model-gateway/logs/lifecycle.jsonl` (the active config dir, default `~/.claude`) and says whether it found an observed supervisor or worker exit. The bounded records include PIDs, orderly setup/stop/restart requests, signals, and recovery outcomes. A force-killed supervisor or OS termination can leave no final record, so a missing exit entry does not prove an orderly shutdown.

The gateway's append-only logs are size-capped. Each `ensure` rotates `guardian.log` and `request-routes.jsonl` once either passes 10MB: the file is copied to a single `.1` predecessor and then truncated in place, so a running supervisor keeps writing into the live file. One predecessor is kept, so each log costs at most twice the cap on disk. `lifecycle.jsonl` and `shim.log` are not rotated.

Running Model Gateway's own suite uses a separate test home and never touches the installed gateway. Codex sessions dropping while tests ran was a supervisor cleanup bug, fixed in this version. Cleanup uses this home's recorded PIDs and targeted ownership checks only: the live command must still identify this install, and the recorded command or start time must match. A stale record is deleted without stopping its reused PID; `doctor` reports `stale pid file guardian: PID <pid> is now <command>`.

If a request fails with `502 model-gateway: the local gateway proxy is temporarily unreachable`, that names a brief connection drop (`ECONNREFUSED`/`ECONNRESET`/`EPIPE`) to a local upstream such as antigravity-claude-proxy, most often mid-restart; recovery is automatic and the request is retried without any action needed. A 502 that instead says the failure "does not look like a transient restart" is not self-healing — run `model-gateway status`, then `doctor` if it persists.

A `429` on a `gpt-*` model comes back as a `rate_limit_error` saying Codex, not Anthropic, is rate limiting the account and that it is not your Claude usage limit, with the upstream's own message and any `Retry-After`. A `claude-*` model does not use Codex. Otherwise wait for the Codex limit to clear. A `429` on a `copilot-*` model is GitHub's Copilot rate limit or quota for the pinned account, and the `rate_limit_error` keeps GitHub's own code (such as `user_weekly_rate_limited`) and any `Retry-After`. A weekly limit is marked as not worth retrying.

If something breaks, describe the symptom:

> My gateway models disappeared from `/model`. Diagnose and fix it.

> Codex fails, but Claude models still work. Repair Model Gateway.

## Troubleshooting model visibility

If every Codex row is missing, ask Claude to run `doctor`. A `codex account: NOT PINNED` or `codex login: REFUSED` line means the tree has no usable Codex login: follow [Connect your Codex account](#connect-your-codex-account). If one model is missing, such as a newly released one, the pinned login's `models_cache.json` does not list it yet. Run `CODEX_HOME=<dir> codex` once with the pinned Codex home, then fully restart Claude Code. A `models.json` edit cannot add a Codex row.

If a Copilot model is missing or refused, check the `copilot:` line in `doctor`. `not logged in` means this tree has no usable GitHub login: run `model-gateway copilot-account login`. `pin mismatch` means the saved model list or the token belongs to another account: run `copilot-models refresh`, or sign in again as the pinned account. If the account is fine but a model is absent, your seat does not list it, it is waiting for a Copilot policy opt-in, or its context window is under 200k. A model under 200k is named after `hidden` on the `copilot:` line (see [Copilot model ids](#copilot-model-ids)). After an opt-in, run `copilot-models refresh`.

If one gateway id fails right away with "There's an issue with the selected model … It may not exist or you may not have access to it", the endpoint Claude Code called answered 404 for that id. Check which endpoint Claude Code is using before you blame the row. An `env.ANTHROPIC_BASE_URL` in a settings file overrides an `ANTHROPIC_BASE_URL` exported in the shell. So `ANTHROPIC_BASE_URL=http://127.0.0.1:<port> claude -p …` still goes wherever the config tree's `settings.json` or the project's `.claude/settings.local.json` points, which may be another relay or gateway with a shorter model list. Every id this gateway advertises, `-fast` and `-ultrafast` included, is served when the request reaches it. The `cache/gateway-models.json` file in the config tree records the `baseUrl` Claude Code last listed models from, and `doctor` names the effective `ANTHROPIC_BASE_URL` source.

Authentication recovery has a different boundary. Log in again with the pinned account (`CODEX_HOME=<dir> codex login`). The gateway reads `auth.json` on every token load, so the next request uses the new login and no process restart is needed just for auth. Settings, discovery-cache, plugin, or model-row changes do require a full restart of the affected project process. `/reload-plugins` alone is not enough.

## Local gateway records

The shim writes request-route metadata to `$CLAUDE_CONFIG_DIR/model-gateway/logs/request-routes.jsonl` by default. Records contain the time, backend, model, request path, route and effort when present, and safe session or agent correlation fields. A Codex record is written once the request finishes and also carries the HTTP status the client got (`status`, 499 when the client went away first), the time from request arrival to that outcome (`latencyMs`), and the email of the tree's pinned Codex account that served it (`accountEmail`), so you can check afterwards which account handled which request. Its `at` is still the request's arrival time. They do not contain request bodies, prompts, messages, tools, authentication, account ids, or arbitrary headers. Set `CODEX_GATEWAY_REQUEST_LOG=0` before the shim starts, then restart the shim through `setup` or `ensure`, to disable this route log. The setting is read by the shim process at startup. `CODEX_GATEWAY_REQUEST_LOG_PATH` changes the file location.

Usage observability also keeps one high-water JSON file per valid session under `$CLAUDE_CONFIG_DIR/model-gateway/request-body/`. It records only the largest forwarded request-body byte count seen for that session and an observation timestamp. It does not contain the request body. No retention period is promised for either local record.

Remote Control gives each project two choices.

### Use RC-compatibility mode

RC-compatibility keeps Model Gateway routed for the project. It maps `api.anthropic.com` to loopback in the hosts file and needs the gateway shim to bind port 80. Gateway rows disappear from `/model`, but only in RC-compatibility mode, explicit gateway ids such as `/model claude-gpt-5.6-terra` still work.

Tell Claude you want to enable, disable, or diagnose RC-compatibility. Its read-only diagnosis checks port 80 before any hosts-file change. If another process already holds the port, RC-compatibility cannot start until that process releases it. Docker Desktop is a common holder and is named in the refusal.

### Turn the gateway off for this project

To get Remote Control without RC-compatibility, remove only `ANTHROPIC_BASE_URL` from the `env` object in that project's `.claude/settings.local.json`. Keep every other gateway setting, then restart Claude Code. The project talks to `api.anthropic.com` directly and Remote Control becomes available.

That project has no gateway models after the restart: gateway rows disappear from `/model` and typed gateway ids do not work either. A manually exported `ANTHROPIC_BASE_URL` still wins over the file edit, so remove that environment variable before restarting if the project remains wired.

The generated [Model Gateway reference](../../reference/model-gateway/) records the agent-facing commands and configuration details used by the skill.
