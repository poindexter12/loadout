# Changelog

## 0.12.4 (2026-12-16)

Released in v4.28.0, up from 0.12.3.

### Fixes

- quartermaster: SessionStart runs as one hook process instead of five, the marketplace freshness refresh runs detached, and the SessionEnd tally returns at once and records in a detached child that stays correct when sessions end together (SQ-480)
- Quartermaster's SessionStart health and billing checks cache their git, doctor, and auth-status probes (SQ-481)
  Every session start and resume ran `claude auth status` for the billing-path warning, and, when a model-gateway install covered the project, `model-gateway.js doctor` plus its own children for the health check. Each exec is a chance to stall behind a machine-wide endpoint-security deadline miss (SQ-478). Both hooks now read these probes from a cache in the quartermaster state directory (`probe-cache/`). A fresh entry spawns nothing. An expired entry is still used, and one detached, single-flight background process refreshes it. A key change always runs live. The git freshness comparison is keyed on the installed commit and the marketplace checkout's HEAD, read from files, so it needs no expiry. A doctor answer, healthy or broken, lasts ten minutes; a doctor that timed out or could not start is refreshed on the next start. `claude auth status` lasts four hours, keyed on which auth variables are set and on the `.credentials.json` and `settings.json` mtimes, so setting or unsetting an API key always re-checks live. Measured against a project-scoped gateway install, a warm start drops from 3 execs (about 230 ms) to none (about 60 ms) for the health hook, and from 1 exec to none for the billing hook. `/quartermaster:loadout-doctor` keeps running every probe live.
- quartermaster: mined hook timeouts count each timeout once when resumed or forked transcripts replay their parent's attachments, and report the budget hit (`hitBudget`, record lag) instead of a duration that read as runtime (SQ-484)
  `friction.hookTimeouts` no longer multiplies timeouts: a timeout is one (instant, hook, command), however many transcripts or resumes wrote it. A record without a timestamp is still counted. A timed-out hook's recorded duration is its budget plus Claude Code's record lag, not its runtime, so `maxDurationMs`, `medianDurationMs` and `maxOverBudgetMs` are replaced by `hitBudget` (for example "hit budget 10 s"), `medianRecordLagMs` and `maxRecordLagMs`.
- quartermaster: the session-start gateway check no longer requires claude-code-proxy, so a healthy model-gateway 0.57.0 raises no finding (SQ-518)
  model-gateway 0.57.0 removed claude-code-proxy, but quartermaster's session-start check still required a proxy version, a running proxy and a `codex auth: authenticated` line, so every session start reported a healthy gateway as broken ("proxy is missing or has no readable version", "proxy or router is down", "not authenticated"). The check now reads the Codex login from doctor's `codex account:` and `codex login:` lines (an unpinned or refused login is still "model-gateway is not authenticated"), keeps the router check (now "model-gateway router is down"), tolerates the optional `copilot:` line, and ignores the proxy lines an older model-gateway still prints. Cached doctor answers written by the old parser are discarded instead of being served for ten minutes. The quartermaster CI leg now also runs when `plugins/model-gateway/lib/commands.js` changes, because its tests pin those doctor phrasings.
- quartermaster: update-loadout no longer says the gateway updater swaps claude-code-proxy; it says setup retires a leftover proxy this tree's old gateway started and leaves ~/.config/claude-code-proxy alone (SQ-519)

## 0.12.3 (2026-12-02)

Released in v4.25.0, up from 0.12.2.

### Fixes

- Quartermaster's SessionStart health check runs model-gateway doctor at most once and no longer times out on startup (SQ-472)
  The SessionStart freshness hook computed the full Loadout audit and then read only the current project's half. That ran `model-gateway.js doctor` twice, once for the global gateway install and once for the project's, each with live HTTP probes under a 3s timeout, plus `claude --version`. With a project-scope gateway installed at `$HOME`, both runs hit the same install on every session start and the hook exceeded its 7s budget. The hook now asks the audit for the project half only, so it spawns doctor at most once and only when a gateway install covers the current project. The full audit used by `/loadout-doctor` is unchanged in output, and it now runs doctor once when the global and project scopes resolve to the same install.

## 0.12.2 (2026-11-21)

Released in v4.19.0, up from 0.12.1.

### Fixes

- Avoid SessionEnd hook cancellation noise during Loadout plugin updates (SQ-434)
  The updater gives short-lived Claude Code plugin subprocesses enough SessionEnd hook time while retaining the caller environment.

## 0.12.1 (2026-11-20)

Released in v4.18.0, up from 0.12.0.

### Fixes

- Add SessionStart hook timing headroom (SQ-406)
- Keep the Quartermaster Stop resupply offer within Claude Code's hook context budget (SQ-427)
  Quartermaster's overdue-resupply Stop guidance no longer embeds checkout-specific plugin and project paths. It remains actionable through the resupply skill's decline command and stays inside Claude Code's 512-byte hook-output budget even from long worktree paths.

## 0.12.0 (2026-11-16)

Released in v4.16.0, up from 0.11.1.

### Features

- Attribute mined hook timeouts to the plugin and command that overran (SQ-393)
  Mined `friction.hookTimeouts` is now `{ total, hooks }` instead of a count per hook event name. Each entry names the timed-out command, the plugin that registers it (resolved from installed plugin manifests, since the transcript keeps `${CLAUDE_PLUGIN_ROOT}` unexpanded), the event names it ran at, and its budget, maximum and median duration, and worst overrun. A command that more than one installed plugin registers for the same event, such as `hooks/registry-writer.js` from model-gateway and sidequest, is reported `ambiguous` with every candidate rather than assigned to one; hooks from user or project settings are `unattributed`, and older records without a command are `unrecorded`. No hook budget changed.

## 0.11.1 (2026-11-05)

Released in v4.15.0, up from 0.11.0.

### Fixes

- The permission auto-allowlist no longer learns a rule from the first word of a chained or multi-line command (SQ-360)
  The allowlist keyed every Bash rule on the first word of the command after collapsing whitespace, so `echo hi && git push` learned `Bash(echo hi:*)`, which then granted `echo hi && git push --force`. Every veto ran against that derived prefix, so a `git push` anywhere but first was never seen.

  The rule key now comes from the same tokenizer the destructive check already uses. A command with more than one statement (a chain, pipe, newline, `$(...)`, backticks, subshell or brace group) earns no rule at all, and neither does one that starts with shell syntax (`for`, `while`, `if`, `(`, `{`), a wrapper (`command`, `eval`, `env`, `exec`), a redirect writer (`cat >`), a flag, a leading operator, or an unterminated quote. Leading `VAR=value` assignments are still stripped, but a substitution's tail is never promoted into the key. The never-learn git check now runs over every statement and substitution, so a ref-mutating `git` subcommand anywhere in the command condemns its fingerprint, including behind a wrapper such as `timeout 30 git push`.

  Rules already written by earlier versions are not removed by this change; retraction is tracked separately.

## 0.11.0 (2026-10-24)

Released in v4.14.0, up from 0.10.1.

### Features

- model-gateway doctor warns about projects still wired to a disabled or stopped gateway (SQ-345)
  `model-gateway doctor` now checks every project recorded in `wired-projects.json`. A project whose settings still point `ANTHROPIC_BASE_URL` at the shim port gets a WARN when the plugin is disabled in the active tree or the shim is not listening, along with that project's exact `env --remove` command. Doctor removes nothing itself. It also lists registry entries whose project directory is gone or whose settings no longer point at the gateway, and prunes them only for `doctor --prune-wired-projects`. A new read-only `wired-projects` command prints the same report, and `update-loadout` runs it when it skips a disabled gateway.

### Fixes

- update-loadout no longer starts model-gateway on a tree that disabled it (SQ-343)
  `update-loadout` used to run `model-gateway setup`, which starts the gateway, even on a tree where `"model-gateway@loadout": false`. The update now skips the gateway step on such a tree and says so. `model-gateway setup` and `ensure` also refuse to download, start, or write anything while the plugin is disabled, and setup lists any recorded projects that still route through the gateway. The gateway also no longer overwrites a `/model` picker cache that belongs to a different gateway.

## 0.10.1 (2026-10-13)

Released in v4.13.0, up from 0.10.0.

### Fixes

- Resolve Quartermaster resupply decline path (SQ-170)
  The resupply decline command now uses the installed Quartermaster CLI path and the active project directory.
- quartermaster: judge an allowlist candidate destructive only where a shell would run the verb (SQ-174)
  `quartermaster allowlist` matched its destructive verbs against the command body as text. It split a command on whitespace and on every shell metacharacter, then tested each resulting word, so a verb that was never in a command position condemned the fingerprint anyway. An allowlist scan of one project blocked 43 Bash fingerprints this way, and the worst of them was `permission:Bash:grep`: `grep -n "struct TestRedirect\|impl TestRedirect\|impl Drop for TestRedirect" baude-core/src/testing.rs` was reported as a "sighted destructive command" after 702 clean approvals, because the `\|` alternation inside the quoted regex split `impl Drop for TestRedirect` into bare words and `Drop` is the SQL verb on the list. The phrase half of the check had the same shape: `rg -n "docker rm" docs/` searching for a string was read as running `docker rm`.

  The classifier now parses the command before it judges it. A small quote-aware tokenizer splits the body into the simple commands a shell would run, at `;`, `&&`, `||`, a pipe, a newline, a command substitution, and a standalone group brace or paren, and records for each word whether any of its text was quoted. Only command positions are tested: the head of each simple command after its leading `FOO=bar` assignments, every unquoted word of a wrapper that runs what follows it (`sudo rm`, `timeout 30 rm`, `xargs -0 rm`), and the word after `find`'s `-exec`. The destructive phrases are matched per simple command with quoted words collapsed, so a phrase can no longer be read out of one argument or spliced across two. Quoted text that something genuinely reads back as code is still followed: the argument after an inline-code flag of a shell, interpreter, or database client (`psql -c "drop table users"`) and a quoted argument to `ssh` are each analyzed as a command in their own right, three levels deep.

  Nothing that actually runs a destructive command became allowlistable. `rg -n foo src/ | xargs rm`, `npm test && sudo rm -rf /tmp/build`, `find . -name "*.o" -exec rm {} \;` and `psql -c "drop table users"` are all still blocked by a sighting, and the regression test asserts that alongside the two false positives, so a later loosening of the parser cannot quietly trade one for the other.

  The second fingerprint in the report, a `cd <repo>` prefix with a shell function definition after it, no longer reaches the destructive classifier at all: it is vetoed as too broad a rule (`arbitrary execution`), which is the correct and correctly worded outcome, so only the text-matching half of the ticket was still live.
- quartermaster: verify grades a permission rule only on the denials that rule actually caused (SQ-280)
  `quartermaster verify` counted every denial that shared an applied `permission:*` rule's fingerprint, whatever had blocked the call. A tool call the user interrupted, one they rejected at the prompt, or one another layer intercepted all counted as that rule failing, so a rule could be graded "worse" on evidence it had nothing to do with. In the 2026-10-07 pass on one project this graded `permission:ToolSearch` worse on a single `interrupted` call and `permission:Agent` worse on six denials the allowlist itself attributes to Sidequest routing. SQ-127 had stopped a rule being blamed for denials on *other* fingerprints; denial kind was never part of that fix.

  The session tally now records which denials the permission system itself raised, kept separately from the all-kinds total per fingerprint, and verify scores a permission decision off that. A fingerprint with no permission-rule denials on either side reports `insufficient-data`, which is silence rather than a bad result. Sessions tallied before the kind was recorded hold a mixed-kind count, so verify declines to judge against those too rather than guess: reading them as permission blocks would keep the old defect, and reading them as zero would invent a clean "before" that makes any later denial look like a regression. Verdicts recorded from here on are earned; a rule whose history predates this change goes quiet until it has sessions that can be attributed.
- Clarify permission denial scoring (SQ-325)
  Clarify that resupply evaluates permission-allowlist rules using only permission-rule denials matching the rule fingerprint.
- quartermaster: deliver resupply reminders as Stop additional context (SQ-328)
  Quartermaster's overdue-resupply Stop hook now emits Claude Code's `hookSpecificOutput.additionalContext` shape instead of blocking the stop. The once-per-session and cross-session cooldown behavior remains unchanged, but the reminder now appears as informational Stop context rather than a hook error.
- quartermaster: stop counting not-applicable gate refusals as friction (SQ-329)
  A refusal from a gate that does not apply to the project, such as Sidequest declining an `Agent` dispatch in a project with no board, no longer counts as a permission denial or a tool error. Four of them used to reach the six-event resupply threshold on their own and fire the nudge in a project whose only possible improvement was adopting machinery the user left out. They are now reported as `friction.denials.notApplicable` and weighted zero.

## 0.10.0 (2026-10-10)

Released in v4.10.0, up from 0.9.0.

### Features

- Own graphify as an opt-in install, upgrade, and surface probe (SQ-313)
  graphify is codebase-mapper's optional structural layer, and the first non-node runtime any Loadout plugin leans on: a Python `uv tool`. Quartermaster now owns its whole lifecycle while keeping it strictly opt-in. `/quartermaster:setup` offers it only when the user takes codebase-mapper, checks for `uv` first and stops at a pointer to uv's installer when it is absent, and records the answer either way under the `plugin:graphify` fingerprint, so a "no" is not re-asked. `/quartermaster:update-loadout` upgrades it when `uv tool list` already names it and never installs it otherwise, surfacing the upgrade's output like the Model Gateway updater's; `--check` reports the installed version, `--dry-run` prints the command, and a failed upgrade is counted while the rest of the update finishes. `/quartermaster:loadout-doctor` adds read-only rows for the installed version, whether the project is in graph mode, and `graphify hook status`.

  The row that earns its place is the CLI surface probe. graphify is upstream software on its own cadence, and the mapper calls it from inside subagents, where a renamed flag surfaces as an empty or confusing answer rather than an error. The probe asserts against `graphify --help` that the five surfaces the mapper invokes still exist and that the version clears the `0.8.38` floor, and the doctor exits non-zero when they do not, so a rename fails loudly in one place instead of silently inside a skill.

  Two names are worth stating because the obvious guess is wrong both times. The PyPI distribution is `graphifyy`, with two y's, and it installs an executable called `graphify`; `graphify` is not a PyPI project at all, so installing that name fails. And the update surface `--help` documents is `update <path>`, while the `graphify <root> --update` form is an accepted but undocumented alias, so the probe takes either spelling rather than failing a healthy install. Detection matches either the `graphifyy` distribution or any uv tool providing the `graphify` executable, and the upgrade targets the distribution name uv actually recorded, so an upstream rename does not leave the updater chasing a package that no longer exists.

## 0.9.0 (2026-10-09)

Released in v4.7.0, up from 0.8.6.

### Features

- quartermaster seeds project rules into .claude/rules and routes personal rules out of the repo (SQ-289)
  Project-derived starter rules go to `.claude/rules/<name>.md`, the directory Claude Code reads natively; cross-project correction themes (response format, voice, tone, punctuation, workflow habits) go to `~/.claude/rules/<name>.md` and never into the repository. The template catalog drops the retired `.claude/live-rules/` store with its manifest, hashes and atomic-rename steps, and uses the native `paths:` scope key instead of `globs:`. Resupply asks the same three-way destination question (repo for anyone, repo for me as `<name>.local.md`, me everywhere) whether or not live-rules is installed, because who a rule is true for decides where it goes and no plugin changes that.

### Fixes

- Use native self-improvement rule sentinel (SQ-301)
  Quartermaster now recognizes the native `.claude/rules/self-improvement.md` sentinel when deciding whether to show its capability charter.

## 0.8.6 (2026-09-29)

Released in v4.1.0, up from 0.8.5.

### Fixes

- model-gateway/quartermaster: updater launcher path now resolves under the active account config dir instead of a shared hardcoded ~/.claude path (SQ-177)
  registry-writer.js and update-loadout.js both resolve the update.js launcher via CLAUDE_CONFIG_DIR (falling back to home/.claude) instead of a literal ~/.claude that every account shared. The reader falls back to the legacy shared path only until the account-scoped launcher has been (re)written.

## 0.8.5 (2026-09-27)

Released in v4.0.0, up from 0.8.4.

### Fixes

- Move cross-plugin test requires into the repo-level integration suite (quartermaster→live-rules, observability→sidequest) (SQ-39)
  Test-only: cross-plugin assertions moved to the repo-level suite; no runtime change.
- Prevent unsafe Quartermaster permission suggestions (SQ-120)
  Quartermaster now rejects unsafe, ephemeral, and non-matching permission suggestions before they can be added to a project allowlist.
- Auto-allowlist stops learning one-off paths; verify scores each rule against its own denials (SQ-127)
  The auto-allowlist no longer counts approvals toward a fingerprint for per-agent worktree paths (`worktrees/<project>/agent-<hex>`, `.claude/worktrees/agent-<hex>`), per-session scratchpad/tmp paths, or `sleep <n>;`-prefixed commands — these are one-off shapes that will never recur, so they never earned a learned rule and only diluted the ones that should. `git tag` and `git update-ref` join the existing ref-mutating never-learn list (push/reset/clean/branch/rm/checkout/restore). The learner also never re-adds an allow rule already covered by an existing deny rule.

  `quartermaster verify` previously scored every applied `permission:*` decision against a session's total denial rate, so an unrelated rise in friction could make an unrelated rule look "worse." It now scores a permission decision against denials whose fingerprint matches that rule's own pattern, and reports `insufficient-data` when that fingerprint saw no denials on either side of the decision.

  SKILL.md's resupply guidance (step 3 and the allowlist output description) was updated to describe the new verdict semantics and the skip/never-learn categories.

## 0.8.4 (2026-09-21)

Released in v3.542.0, up from 0.8.3.

### Fixes

- Heal statuslines in active account tree (SQ-52)
  Quartermaster now repairs managed statusline shims in the active Claude account tree.

## 0.8.3 (2026-09-21)

Released in v3.541.0, up from 0.8.2.

### Fixes

- Quartermaster doctor read paths now follow CLAUDE_CONFIG_DIR instead of ~/.claude (SQ-46) [`80531aa`](https://github.com/poindexter12/loadout/commit/80531aae)
  `update-loadout --check`, the SessionStart freshness hook, and the loadout-doctor skill's
  observability lookup now resolve the plugin registry, known marketplaces, and user
  settings.json through `CLAUDE_CONFIG_DIR` (falling back to `~/.claude`), matching the resolver
  already used for settings writes. On multi-account machines this stops the doctor from reading
  the wrong account's tree, which produced blocking false findings and masked the model-gateway
  health check.
- Freshness hooks now follow CLAUDE_CONFIG_DIR (SQ-60)
  Quartermaster's UserPromptSubmit and Stop freshness hooks now read installed plugins and
  store marketplace freshness caches in `CLAUDE_CONFIG_DIR` (falling back to `~/.claude`). This
  restores update and reload notifications for non-default account trees without writing cache
  state into another account's configuration.

## 0.8.2 (2026-09-16)

Released in v3.540.0, up from 0.8.1.

### Fixes

- Honor CLAUDE_CONFIG_DIR when resolving the Claude config tree (dispatch gate, discovery, global settings writes) (SQ-27) [`368efe2`](https://github.com/poindexter12/loadout/commit/368efe2b)
- Resupply skill description leads with reuse-first, matching UP-001 behavior (SQ-38) [`e8112ee`](https://github.com/poindexter12/loadout/commit/e8112eebc4fee5b6db7f4675b632bab772617fbb)

## 0.8.1 (2026-09-15)

Released in v3.539.0, up from 0.8.0.

### Fixes

- Quartermaster reuse-first rules (UP-001) [`08336c2`](https://github.com/poindexter12/loadout/commit/08336c2c)

## 0.8.0 (2026-09-10)

Released in v3.537.0, up from 0.7.7.

### Features

- Rename update-toolshed to update-loadout and the freshness bypass env var to LOADOUT_FRESHNESS_BYPASS (SQ-6) [`9dbf6d8`](https://github.com/poindexter12/loadout/commit/9dbf6d824575fb6c305d938fba7edbaad4a25a17)
- Rename toolshed-doctor to loadout-doctor and sweep internal toolshed identifiers (SQ-10) [`ed5ef1c`](https://github.com/poindexter12/loadout/commit/ed5ef1c7138c3af0c7da33ab502b153a910e2e6a)
- Rename the marketplace to Loadout: installs read <plugin>@loadout from poindexter12/loadout (SQ-2540) [`39033d5`](https://github.com/poindexter12/loadout/commit/39033d5cd47f1718072dd186303c6a0f56b21085)

### Fixes

- Rebrand plugin author from Eigenwise to poindexter12 in manifests (SQ-1) [`71c1995`](https://github.com/poindexter12/loadout/commit/71c19953d7b6d6dbaf42918a325c48aedb1ce946)
- Repoint docs, install specs, and support links at the poindexter12 fork with attribution to Eigenwise (SQ-2539) [`e1a8f37`](https://github.com/poindexter12/loadout/commit/e1a8f37a7872ef770c9279271b497e75f972abcd)

## 0.7.7 (2026-09-09)

Released in v3.534.0, up from 0.7.6.

### Fixes

- Correct Quartermaster maintenance guidance (SQ-2534)
  Use the namespaced Quartermaster commands and document Live Rules reinjection cadence accurately.

## 0.7.6 (2026-09-08)

Released in v3.533.0, up from 0.7.5.

### Fixes

- Clarify Quartermaster setup and privacy guidance (SQ-2512)
  Clarifies the guided setup handoff, registry-wide update scope, bounded session-summary privacy boundary, and maintenance reload rules.
- Sync skill-text assertions after the documentation reword (SQ-2522)
  Test-only: the handoff and updater skill assertions now match the reworded prose without weakening the contract they check.

## 0.7.5 (2026-09-07)

Released in v3.525.0, up from 0.7.4.

### Fixes

- Recommend a consistent Codex compaction window (SQ-2493) [`2994017`](https://github.com/Eigenwise/eigenwise-toolshed/commit/2994017d5dc91ffc86c309589dbfbc8b7cf0cacb)

## 0.7.4 (2026-09-07)

Released in v3.523.0, up from 0.7.3.

### Fixes

- Refresh marketplace freshness at Stop time (SQ-2489)

## 0.7.3 (2026-09-06)

Released in v3.520.0, up from 0.7.2.

### Fixes

- Give local prompt hooks room under load (SQ-2466)
  Raise the local observability lifecycle hooks, request-body preflight, and Quartermaster prompt freshness hook from 2-3 seconds to 10 seconds. Session-start hooks that spawn processes or make network calls keep their existing budgets.

## 0.7.2 (2026-09-05)

Released in v3.519.0, up from 0.7.1.

### Fixes

- Preserve gateway startup health-check failures (SQ-2445)
- Ignore archived Sidequest boards in health audit (SQ-2449)
  Quartermaster now ignores archived Sidequest boards when reporting project and local install health.

## 0.7.1 (2026-08-27)

Released in v3.506.0, up from 0.7.0.

### Fixes

- Summarize blocked permission allowlist reports (SQ-2361)
- Keep successful hook attachments out of Quartermaster errors (SQ-2364)
  Quartermaster now separates hook timeouts from failed hooks and ignores successful context attachments.
- Improve existing Quartermaster capabilities during resupply (SQ-2366)

## 0.7.0 (2026-08-25)

Released in v3.505.0, up from 0.6.1.

### Features

- Force the Quartermaster resupply offer at a real pause (SQ-2360)

## 0.6.1 (2026-08-23)

Released in v3.503.0, up from 0.6.0.

### Fixes

- Quartermaster scope guidance defaults to project installs (SQ-2347)
  Quartermaster guidance now covers every supported scope and defaults examples to project installs.
- Describe scoped gateway wiring (SQ-2350)
  Describe Model Gateway project and machine-wide wiring scopes in updater and telemetry guidance.
- Refresh renamed plugin prose (SQ-2352)
  Refresh stale Workbench and codex-gateway prose to the current Observability and model-gateway names, and clarify Quartermaster's managed status-line healing output.

## 0.6.0 (2026-08-20)

Released in v3.494.0, up from 0.5.5.

### Features

- Move Workbench into Quartermaster (SQ-2307)
  Quartermaster now includes Toolshed updates, health checks, workspace settings support, and freshness hooks. The separate Workbench plugin is gone.
- Use project scope for new Toolshed installs (SQ-2308)

## 0.5.5 (2026-08-20)

Released in v3.491.0, up from 0.5.4.

### Fixes

- Align the Workbench and Quartermaster READMEs with what code-intel and live rules actually do (SQ-2291)
  Name Python and the upward language-server search in the code-intel section, and stop describing the setup-seeded live rule as per-prompt.

## 0.5.4 (2026-08-17)

Released in v3.481.0, up from 0.5.3.

### Fixes

- Canonicalize Quartermaster project state paths (SQ-2216)
  Quartermaster now shares state and decision verification across equivalent project path spellings, and migrates existing raw-keyed state files on first read.

## 0.5.3 (2026-08-15)

Released in v3.463.0, up from 0.5.2.

### Fixes

- Remove the retired retro runtime alias (SQ-1966)
  Quartermaster no longer accepts the retired `mark-retro` command. Use `mark-resupply`.

## 0.5.2 (2026-08-13)

Released in v3.462.0, up from 0.5.1.

### Fixes

- Add approved optimization rounds (SQ-1908)
  Quartermaster now proactively offers a focused development-setup optimization round and waits for current approval unless the user has explicitly granted standing permission. Sidequest now keeps specific one-file and one-prompt requests inline by default, while requiring approval before proactive or expanded work unless standing permission covers it.

## 0.5.1 (2026-08-13)

Released in v3.460.0, up from 0.5.0.

### Fixes

- Learn repeated permission approvals (SQ-1859)
  Quartermaster can now opt into learning repeatedly approved safe permission rules for each project.

## 0.5.0 (2026-08-12)

Released in v3.456.0, up from 0.4.1.

### Features

- Add C++ code intelligence (SQ-1840)
  Workbench can use clangd for C and C++ when the project supplies a current compile database.

## 0.4.1 (2026-08-12)

Released in v3.455.0, up from 0.4.0.

### Fixes

- Generalize code-intel tools across languages (SQ-1836) [`94e32b0`](https://github.com/Eigenwise/eigenwise-toolshed/commit/94e32b07)
  Generalized the code-intel MCP tools from typescript_definition, typescript_references, and typescript_diagnostics to definition, references, and diagnostics; each call now selects its language server from the requested file extension. Client registry keys by (root, language) so one root can host several servers. Quartermaster setup reference updated to the new tool names.

## 0.4.0 (2026-08-11)

Released in v3.448.0, up from 0.3.0.

### Features

- Carry the capability-capture charter into every session and run resupply proactively (SQ-1822)
  The SessionStart hook now keeps the capability-capture charter in front of Claude (turn the task done three times into a skill, map entry, rule, or measurement, offered in the moment), stepping aside where setup seeded the per-prompt live rule. The resupply nudge has Claude run the pass at the next natural pause instead of merely suggesting it, and fires sooner: 4 sessions / 6 friction events / 24h cooldown.

## 0.3.0 (2026-08-11)

Released in v3.444.0, up from 0.2.2.

### Features

- /quartermaster:retro becomes /quartermaster:resupply, and asks what would make the work easier (SQ-1815)
  **The command changed: `/quartermaster:retro` is now `/quartermaster:resupply`.** Your session tallies and decision ledger carry over untouched, including the timestamp of your last pass.

  The old skill was a friction hunt: count the denials, the corrections, the interrupts, the commands you kept retyping, then fix those. That misses the improvements that matter most, because the best ones leave no trace. When you need a measurement that doesn't exist yet, nothing errors, nothing gets denied, nobody corrects you, and you only do it once, so every "did this happen repeatedly" threshold skips right past it. Removing friction gets you back to the speed you already expected. Adding a capability moves that baseline.

  So the pass now starts from what you're actually trying to get done, then looks for what's missing against it, in value order: something you have no way to measure, work you keep doing by hand, knowledge you keep re-deriving, and only then the setup pushing back at you. Findings route to a new destination list that puts a measurement built as a committed skill at the top and permissions near the bottom, with a project-knowledge destination that didn't exist before.

  A goal phrased as a standard ("make it reliable", "make sure the output is correct") is the case this is really aimed at. You can't close one of those without a way to check it, so every fix underneath stays a guess and the same argument reopens a week later. That missing ruler is now the highest-value thing the skill can propose.

  Hence the name. A quartermaster keeps a unit supplied: `setup` outfits a new workspace, and `resupply` works out what an existing one is short of and gets it. "Retro" pointed backwards at what went wrong, which is exactly the frame this drops.

  The self-improvement live rule that quartermaster installs on every workspace got the same treatment, and both it and the skill now send new skills through skill-creator instead of suggesting it in passing. Hand-rolled skill files tend to encode the one example in front of you and end up too vague to trigger when you need them.

  Value order is where the pass *looks*, not the order it *proposes* in. A missing measurement leads only when the history actually attests it: a goal restated and never met, a check improvised dozens of times, one question answered two different ways. Read off a single session title plus a habit, it gets labelled as inference and ranks below the cheap fixes you can be sure about, and on a project holding no standard at all the honest answer is that there's nothing to build. That distinction came out of running the skill against three sandboxed histories: without it, a project shipping steadily against a working test suite got an invented measurement gap ranked first, above two well-evidenced fixes.

  Numbers quoted back at you are now the aggregate's numbers as it reports them, and nothing gets shown as a command that was run unless it was. The whole point of mining is that you don't have to take the pass on trust.

## 0.2.2 (2026-08-10)

Released in v3.441.0, up from 0.2.1.

### Fixes

- Retire Codegraph (SQ-1812)
  Codegraph is gone: the plugin, its marketplace entry, its docs page, and its MCP server. It never earned its keep next to the tools already in the shed. Grep, LSP, and Codebase Mapper cover the same ground without a pinned Pyright, a pinned TypeScript, a SQLite graph, and a 16-second query.

  Nothing else depended on it. Quartermaster's setup skill no longer has to explain why not to recommend it.

  If you have it installed, remove it in `/plugin` and delete `~/.claude/codegraph` (the graph snapshots and the pinned runtimes, which run to a gigabyte or so). Nothing else on disk is left behind.

## 0.2.1 (2026-08-10)

Released in v3.438.0, up from 0.2.0.

### Fixes

- Quartermaster setup explains what each Toolshed plugin is (SQ-1798)
  The setup skill now describes what each Toolshed plugin does before the reason to install it, so Claude can explain a proposal instead of only naming it. It also says plainly that every piece is independent and opt-in, and that Sidequest is the routing and executor system rather than a ticket tracker.

## 0.2.0 (2026-08-10)

Released in v3.437.0, up from 0.1.0.

### Features

- Add quartermaster; retire playbook and init-workspace (QM-1)
  quartermaster joins the shed: transcript-mining retros with a decision ledger and outcome verification, plus a history-grounded workspace setup skill that replaces workbench's init-workspace. playbook is retired; its verify-discipline skill moves into sidequest (executor skill pin updated to sidequest:verify-discipline).

## 0.1.0

Initial release.

- `mine`: streamed signal extraction from recent transcripts (friction, attribution, habits),
  bounded output, subagent transcripts included.
- `retro` skill: findings routed to plugin installs, rules, permission allowlist entries,
  disables, or new skills; per-item approval; decision ledger with rejection memory.
- `setup` skill: workspace setup for new or existing projects, grounded in cross-project
  history; installs and verifies the Toolshed core and stack plugins around the reload boundary.
  Replaces workbench's `init-workspace` and inherits its reference catalog.
- `verify`: before/after per-session comparison of the signal each applied decision targeted.
- SessionEnd tally hook and threshold-gated SessionStart nudge (72h cooldown, no analysis).
