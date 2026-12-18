'use strict';
/**
 * sidequest - runtime exec agent sync (SQ-158)
 *
 * bundledExecutorSources() generates the complete stable executor ladder for
 * both Claude and Codex dispatch, independent of the live routing taxonomy.
 * Build writes those sources into this plugin's agents/ directory, so Claude Code
 * discovers them while it loads the plugin rather than after SessionStart work.
 *
 * migrateExecAgents() removes only recognized, marked definitions from prior
 * releases in the user agent directory. It never creates that directory or
 * changes an unmarked user-authored agent. A per-ticket dispatch nonce binds the
 * briefing to its authoritative prepared dispatch and rejects stale holders after
 * a re-dispatch.
 *
 * A registered agent file with a `model: <full-id>` frontmatter pin genuinely
 * runs through codex-gateway when spawned with the Agent `model` parameter
 * omitted. Passing an Agent `model` value overrides the pin, so Codex routes
 * advertise `model: null`. Codex routes share TWO executors total
 * (sidequest-exec-dispatch.md and sidequest-exec-dispatch-readonly.md, pinned
 * to the virtual claude-codex-auto): the real model AND effort ride each
 * dispatch briefing as a [sidequest-route model=... effort=...] marker the
 * codex-gateway shim resolves per request (SQ-347/SQ-348), overwriting
 * output_config.effort, so per-effort dispatch defs carried dead frontmatter.
 * The Claude ladder stays per-effort: the Agent tool has no effort parameter,
 * leaving frontmatter as the only carrier. The def set is therefore fixed —
 * route edits never write or register agent files.
 *
 * SQ-300 landed the dispatch half and flipped the default. A codex route now
 * resolves to a RUNTIME per-(model, effort) definition
 * (sidequest-exec-codex-<token>-<effort>, plus a -readonly- twin) that pins the
 * PUBLISHED id in `model:` and the effort in `effort:`; the Agent `model`
 * parameter stays omitted so the pin applies, and no route marker is emitted.
 * Those definitions are written into the user agent directory, because external
 * models are discovered at runtime and this plugin's agents/ directory is fixed
 * at build time. They are registered at agentsync time for the routes the
 * configured taxonomy actually uses (configuredDispatchPins), so they exist
 * before any dispatch in the session, and written again if absent when a
 * dispatch stub is rendered, which covers a ticket-level override outside the
 * taxonomy. Marker emission survives as an explicit opt-out
 * (SIDEQUEST_DISPATCH_EFFORT_CARRIER / the dispatch-effort-carrier home setting
 * set to "marker") for a relay that resolves only the marker; it is never
 * auto-detected, since relay capability is invisible in discovery.
 *
 * SQ-298 decided how effort travels, and recorded why it could not go away in
 * that ticket. Kept here so it is not re-derived:
 *
 *   Effort carrier: `output_config.effort` on the request body. Claude Code
 *   already emits it from a definition's `effort:` frontmatter, and
 *   model-gateway's grok backend already honours it on a marker-free
 *   `via: 'direct'` route (grok-backend.js:213 maps it to `reasoning.effort`).
 *   So a relay needs no Sidequest-specific grammar for effort at all; it maps
 *   `output_config.effort` to `reasoning_effort`, clamping xhigh/max to high.
 *   Rejected: effort-suffixed model ids (multiplies the published roster and
 *   pollutes every human /model picker) and a new request header (Sidequest
 *   never makes the request, so its only per-dispatch header lever is
 *   process-global env — identical for two concurrent executors at different
 *   efforts, therefore unusable).
 *
 *   Why the MODEL id still needs the marker: a resolved id can only reach the
 *   wire through a definition's `model:` frontmatter pin. It cannot ride the
 *   Agent tool's `model` parameter, which is an alias enum
 *   (sonnet|opus|haiku|fable) and rejects `claude-gpt-5.6-terra[1m]` outright.
 *   Since external models are discovered at runtime and this def set is fixed
 *   at build time, pinning real ids means runtime per-(model, effort)
 *   definitions, which moves the bundledAgentType and force-exec-bypass hook
 *   gates with it. The data is already in hand when that lands:
 *   `exec.apiModel`/`exec.spawnId` carry the full published id, while the
 *   marker deliberately carries a stripped form (routing.ts dispatchModelFor
 *   drops the `claude-` prefix and the `[1m]` suffix, so the marker id is NOT
 *   the published id — a second gateway-specific convention a relay would
 *   otherwise have to mirror).
 *
 * Marker emission below is now the compatibility path rather than the default:
 * it is the only carriage a pre-0.53 model-gateway resolves.
 *
 * syncExecAgents() renders through scripts/_exec-template.md via
 * renderExecAgent() below, so the ticket-execution protocol body stays in one
 * place for every generated file.
 *
 * Lifecycle safety: every stable executor file this module writes starts with
 * the generation-two MARKER on its own line. A file WITHOUT either recognized
 * marker — whether or not its name collides with one we'd generate — is NEVER
 * written, overwritten, or deleted; it isn't ours.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('node:child_process');
const { resolveClaudeHome, resolveClaudeAgentsDir } = require('./claude-home.js');
const { stableClaudeName, stableDispatchName, stableReadOnlyClaudeName, stableReadOnlyDispatchName, stablePinnedDispatchName, stableReadOnlyPinnedDispatchName, dispatchPinToken, DIAGNOSTIC_PROBE_NAME, bundledAgentType } = require('./exec-names.js');
const { createWorktreeLease, worktreeResumeDecision } = require('./kernel/worktree.js');
const crypto = require('crypto');
const store = require('./store.js');
const questionLog = require('./store/question-log.js');
// store.ts passes commit-scope into its layers but never re-exports it, so the
// `store.commitScope?.…` this file used read undefined and optional-chained the
// release-fragment line away without erroring. Require the module directly.
const commitScope = require('./commit-scope.js');
const { worktreeRoot } = require('./worktrees.js');
const { spawnDescription } = store;
const { compileContextProjection, contextRetrieval, contextRevision } = require('./context-packet.js');
const { canonicalPreparedDispatchExecutor } = require('./prepared-dispatch.js');
const { verificationRequirement, classifyVerificationKind } = require('./kernel/verification.js');

type SyncOptions = { dir?: string; readOnlyDeniedTools?: any };
type SyncResult = { written: number; removed: number; unchanged: number };
type FastSyncResult = SyncResult & { skipped: boolean; installHash: string; pins?: SyncResult };

const TEMPLATE_PATH = path.join(__dirname, '..', 'scripts', '_exec-template.md');

// Generation two deliberately differs from LEGACY_MARKER before its closing
// delimiter. Pre-1.84 Sidequest only checks for the full legacy marker, so it
// treats gen2 files as user-authored and leaves them alone during version skew.
const LEGACY_MARKER = '<!-- generated-by: sidequest-agentsync -->';
const MARKER = '<!-- generated-by: sidequest-agentsync gen2 -->';
// No generational marker change is needed for temporary definitions: they are
// nonce-named and short-lived, so stale version sessions cannot disrupt the
// stable ladder through this cleanup path.
const TEMP_MARKER = '<!-- generated-by: sidequest-native-agent -->';
const TEMP_PREFIX = 'sidequest-native-';
const TICKET_PREFIX = 'sidequest-ticket-';
const RELOAD_NOTICE = 'Reload plugins before spawning newly created temporary native agents.';
const RESTART_NOTICE = RELOAD_NOTICE;
const ARTIFACT_LIFECYCLE_MARKER = '[sidequest-artifact-mode]';

const NON_MAX_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const EXEC_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EXECUTOR_CHECKPOINT_TOOL_ROUNDS = 100;
const EXECUTOR_CONTRADICTION_RULE = 'Executor contradiction rule: An anchor is orientation, not a contract. When an anchor names the wrong file, locate the file the work actually needs. If that file is inside declared scope, correct the anchor in your handback and continue. Stop and report a contradiction only when the needed file is outside declared scope or the ticket premise is false. Scope limits writes, never reads: reading any worktree path is allowed. Before reporting, check it and include the checked path or target and result. An existing out-of-scope path or declared output is context, not a contradiction. After evidence of absence, do not redesign the ticket, reject the base, or invent a substitute.';

// CLEANUP TARGET ONLY. Earlier releases generated stable executors — and, up to
// 5.8.0, every Codex dispatch pin — in this directory, which follows SIDEQUEST_HOME.
// The migration sweep below keeps reading it so those files are still retired, but
// nothing is written here any more: Claude Code never loads agents from a
// SIDEQUEST_HOME tree, so a definition written here is undiscoverable (SQ-316).
// Writers use dispatchPinsDir() instead.
function defaultAgentsDir() {
  const explicit = process.env.SIDEQUEST_AGENTS_DIR;
  if (explicit && String(explicit).trim()) return path.resolve(String(explicit).trim());
  const home = process.env.SIDEQUEST_HOME;
  if (home && String(home).trim()) return path.join(path.resolve(String(home).trim()), 'agents');
  return path.join(resolveClaudeHome(), 'agents');
}

// WRITE TARGET for every agent definition Sidequest registers at runtime (the
// per-(model, effort) Codex dispatch pins and temporary native executors). It must be
// a directory Claude Code's agent loader reads, which is `<claude home>/agents` and
// never `$SIDEQUEST_HOME/agents`; see resolveClaudeAgentsDir (SQ-316).
function dispatchPinsDir() {
  return resolveClaudeAgentsDir();
}

// Both resolvers, deduped, newest-first: the directory runtime definitions are written
// to, then the legacy SIDEQUEST_HOME one when it differs. Cleanup paths walk both so a
// pre-SQ-316 session's leftovers are still retired.
function agentDirsForCleanup(): string[] {
  const dirs = [dispatchPinsDir(), defaultAgentsDir()];
  return dirs.filter((dir, index) => dirs.indexOf(dir) === index);
}

// The virtual model id the codex-gateway shim (>=0.9.0) resolves per request
// from the route marker below. Must match the gateway's advertised id.
const DISPATCH_MODEL_ID = 'claude-codex-auto';
const ROUTE_MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const EMITTED_ROUTE_MARKER_RE = /^\[sidequest-route model=[a-z0-9][a-z0-9.-]{0,63} effort=(low|medium|high|xhigh|max)\]$/;
// Unanchored: a marker EMBEDDED in a label (leading whitespace, trailing title
// text) must still be caught, or the raw tag leaks into the agent-list row.
const EMBEDDED_ROUTE_MARKER_RE = /\[sidequest-route model=[a-z0-9][a-z0-9.-]{0,63} effort=(?:low|medium|high|xhigh|max)\]/gi;

// The exact marker grammar the shim scans for. Throws rather than emitting a
// marker the gateway would silently ignore (which would 400 the whole run).
function routeMarker(dispatchModel?: any, effort?: any) {
  const model = String(dispatchModel || '');
  const markerEffort = String(effort || '');
  if (!ROUTE_MODEL_RE.test(model)) throw new Error(`dispatch model id is not marker-safe: ${dispatchModel}`);
  if (!EXEC_EFFORTS.includes(markerEffort)) throw new Error(`dispatch effort is not marker-safe: ${effort}`);
  const marker = `[sidequest-route model=${model} effort=${markerEffort}]`;
  if (!EMITTED_ROUTE_MARKER_RE.test(marker)) throw new Error('dispatch route marker does not match the gateway grammar.');
  return marker;
}

function workflowRecipe(category?: any, resolved?: any) {
  const exec = resolved && resolved.exec;
  if (!category || !exec) throw new Error('A resolved category route is required.');

  const recipe: any = {
    project: category.project,
    category: category.id,
    categoryName: category.name,
    backend: exec.backend,
    route: { model: resolved.model, effort: resolved.effort },
    runsLabel: exec.runsLabel,
    agent: null,
    effortCarrier: null,
    warnings: Array.isArray(resolved.warnings) ? resolved.warnings.slice() : [],
  };

  if (exec.backend === 'codex' && exec.effortCarrier === 'frontmatter') {
    // Both halves ride the pinned definition's frontmatter, so the recipe
    // advertises the published id it pins and no prompt prefix at all.
    recipe.agent = { model: exec.pinnedModel, promptPrefix: '' };
    recipe.effortCarrier = 'frontmatter';
  } else if (exec.backend === 'codex') {
    recipe.agent = {
      model: DISPATCH_MODEL_ID,
      promptPrefix: `${routeMarker(exec.dispatchModel, resolved.effort)}\n\n`,
    };
    recipe.effortCarrier = 'marker';
  } else {
    recipe.agent = { model: exec.model, promptPrefix: '' };
    recipe.effortCarrier = 'none';
  }

  return recipe;
}

// Render one agent file's full source from the shared template. Every runtime
// file is user-scoped rather than plugin-scoped so Claude Code honors its
// permissionMode: bypassPermissions frontmatter. `name` and `effort` are
// required; `modelId`, `marker`, and `extraNote` are optional.
const EXECUTOR_SKILLS = ['sidequest:verify-discipline'];

// Never emit a `tools:` line. `default` is a --allowedTools CLI sentinel, not a valid
// agent-frontmatter tool name, so `tools: default, Skill(...)` became an allow-list that
// matched nothing: executors spawned with no Bash and no board MCP tools and could not
// even fetch their briefing. It shipped in 4.40.6 and broke dispatch on every project
// until 4.40.9. The agent listing hid it by rendering the same definition as "All tools",
// so the only proof is a subagent transcript with zero tool calls.
// Skill loading is pinned by `skills:` below; pinning is not restriction, and an executor
// that cannot run a command is strictly worse than one that can load an extra skill.

// Read-only is expressed as a DENY list, not an allow list.
//
// The allow list this replaces enumerated all 54 board tools plus 8 core ones, so it
// restricted nothing on the board side; it cost ~570 tokens of injected frontmatter per
// definition, ten definitions over, purely to leave Edit/Write/NotebookEdit out. It also
// had two failures nobody chose: any tool added later was invisible until someone updated
// the list, and every non-board MCP server was silently excluded — which is why
// visual-evaluation, a read-only category, could not reach Playwright.
//
// This is not a write-proof sandbox and should not be described as one. Bash stays,
// because a reviewer has to be able to run the suite, and Bash can obviously write.
const READ_ONLY_DENIED_TOOLS = [
  'Edit', 'Write', 'NotebookEdit',
  // A read-only ticket reports findings; it does not fan out or publish outward. Both
  // were already excluded by the old allow list, so this keeps behaviour identical.
  'Agent', 'Artifact',
  // Drives the user's real, logged-in browser. Playwright is the isolated one and stays
  // available, per the house rule that UI verification goes through it.
  'mcp__claude-in-chrome',
];

function resolveReadOnlyTools(readOnlyDeniedTools?: any) {
  const extra = Array.isArray(readOnlyDeniedTools) ? readOnlyDeniedTools : [];
  return {
    tools: null,
    disallowedTools: [...new Set([...READ_ONLY_DENIED_TOOLS, ...extra])],
  };
}

function readOnlyNote() {
  return "\n\n**Read-only role:** Do not modify the repository working tree. Bash is for inspection, tests, and verification, not edits. Keep temporary files outside the repository working tree, and do not install packages into the project's package.json or node_modules. If this ticket requires an edit, write a board blocker comment naming the needed change and why, then release the ticket.";
}

function renderDiagnosticProbe() {
  return [
    '---',
    `name: ${DIAGNOSTIC_PROBE_NAME}`,
    'description: Sidequest dispatch self-test.',
    'model: haiku',
    'maxTurns: 3',
    'tools: Read, Glob, Grep',
    'permissionMode: bypassPermissions',
    '---',
    MARKER,
    'Diagnose only the Agent spawn path. Read repository files and report concise evidence. Do not edit, run commands, use network tools, delegate, mention tickets, or investigate ordinary work.',
    '',
  ].join('\n');
}

function renderExecAgent({ name, effort, modelId, marker, extraNote, ticketBrief, tools, disallowedTools, skills = EXECUTOR_SKILLS }: any) {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const toolsLine = Array.isArray(tools) && tools.length ? `tools: ${tools.join(', ')}\n` : '';
  const disallowedToolsLine = Array.isArray(disallowedTools) && disallowedTools.length ? `disallowedTools: ${disallowedTools.join(', ')}\n` : '';
  const skillsLine = Array.isArray(skills) && skills.length ? `skills:\n${skills.map((skill) => `  - ${skill}`).join('\n')}\n` : '';
  return template
    .split('{{NAME}}').join(String(name))
    .split('{{EFFORT}}').join(String(effort))
    .split('{{MODEL_FRONTMATTER}}').join(modelId ? `\nmodel: ${modelId}` : '')
    .split('{{CHECKPOINT_TOOL_ROUNDS}}').join(String(EXECUTOR_CHECKPOINT_TOOL_ROUNDS))
    .split('permissionMode: bypassPermissions').join(`${toolsLine}${disallowedToolsLine}${skillsLine}permissionMode: bypassPermissions`)
    .split('{{MARKER}}').join(marker || '')
    .split('{{EXTRA_NOTE}}').join(extraNote || '')
    .split('{{TICKET_BRIEF}}').join(`${PER_DISPATCH_SCRATCH_RULE}\n${EXECUTOR_QUESTION_RULE}\nTeammate subagent fan-out must omit the Agent \`name\` parameter; named teammate spawns are rejected by the harness.${ticketBrief ? `\n\n${ticketBrief}` : ''}`);
}

// SQ-327: the harness hands an executor its orchestrating session's scratchpad,
// and every executor that session spawns gets the same one. On 2026-10-12 two
// concurrent executors (SQ-267, SQ-224) both wrote scratchpad/negative-control.js.
// Sidequest cannot give a dispatch a scratchpad of its own (the path comes from
// the harness), so the contract namespaces it instead: the agent definition
// states the rule, and the briefing names the exact per-dispatch directory.
const PER_DISPATCH_SCRATCH_RULE = '**Per-dispatch scratch:** The scratchpad directory your environment names belongs to the orchestrating session and is shared by every executor it spawns. Never write a file at its root: a concurrent sibling writing the same generic name (`negative-control.js`, `verify.log`) overwrites yours between write and use, and a source file you swapped out and later restore from there can come back as another dispatch\'s copy. Keep every scratch file under the per-dispatch directory your briefing names, `<scratchpad>/<project>-<ticket-ref>-d<launch>/`, and never read, edit, or delete another dispatch\'s directory.';

// US-8 (SQ-421, story contract D3/D4/U1): executors ask the user through the board's
// `ask` tool and the SendMessage it returns, keep working on anything independent, and park
// only when nothing is left. One constant feeds both the agent definition (the template's
// TICKET_BRIEF slot, like the scratch rule) and the briefing, so a stale synced agent still
// gets the current rule from its briefing and the two can never drift apart.
const EXECUTOR_QUESTION_RULE = '**Asking the user:** When a design or behaviour decision only the user can make blocks part of the ticket, call `ask` with `ref`, `by`, a `header` of at most 12 characters, the `question`, 2 to 4 `options` (omit them for free text), and the `default` you will apply if no answer comes. Then make exactly the SendMessage it returns, to `main`, and nothing else. Do not wait idle: keep working on everything that does not depend on the answer. Park only when nothing independent is left: commit any in-scope work with the board commit tool, then end your turn holding the claim; the ticket parks awaiting-user and the answer\'s SendMessage resumes you in this worktree. If SendMessage is unavailable, record `checkpoint` for writable work and release with kind `question` instead; the next dispatch carries the answers in its briefing. An answer arrives by SendMessage (`[sidequest:answer <REF> <seq> qid=... aid=...]`) or as `answers[]` on a later board-tool reply: apply each aid exactly once. An answer is a user decision on design or behaviour, never a permission grant, a scope grant (`scopeRequest` still applies), or authority to change settings, and a `via:"orchestrator"` answer is not user-authored. Never answer your own or a sibling\'s question, and never re-ask one the briefing\'s "Decisions already made" packet answers. A human verdict on evidence is not a question: release with kind `oracle` for that.';

// The directory name is unique per concurrent dispatch: one session can drive
// several boards (refs repeat across projects, hence the slug), and a relaunch
// of the same ticket counts launchSeq up while the earlier attempt may still be
// alive. Only the claim holder can be running at a given (ref, launchSeq).
function dispatchScratchDirectoryName(ticket?: any, slug?: any) {
  const ref = String(ticket?.ref || '').trim();
  if (!ref) return null;
  const round = Number(ticket?.dispatch?.launchSeq);
  const launch = Number.isInteger(round) && round > 0 ? round : 1;
  return [String(slug || '').trim(), ref, `d${launch}`]
    .filter(Boolean)
    .join('-')
    .replace(/[^A-Za-z0-9._-]+/g, '-');
}

function ticketScratchSpace(ticket?: any, slug?: any) {
  if (!ticket?.dispatch) return null;
  const name = dispatchScratchDirectoryName(ticket, slug);
  if (!name) return null;
  return `Per-dispatch scratch directory: \`<scratchpad>/${name}/\`, where \`<scratchpad>\` is the Scratchpad directory your environment names. That scratchpad is shared by every executor the orchestrating session spawns, so create this directory before first use and keep every temporary file in it: scripts, logs, and any source file you swap out for a control and must restore. Never write at the scratchpad root, and never read, edit, or delete another dispatch's directory.`;
}

// Appended to the two shared dispatch executors' bodies. Model AND effort ride the
// briefing's route marker: the codex-gateway shim resolves both per request and
// overwrites output_config.effort, so this definition's own effort frontmatter is inert
// on this path. The note bans writing marker-shaped text anywhere else (the gateway
// takes the last occurrence in the conversation).
function dispatchNote() {
  return `\n\n_This agent is the shared Sidequest executor for every Codex-backed route at every effort. Its \`model: ${DISPATCH_MODEL_ID}\` pin is virtual: the codex-gateway shim resolves the real Codex model AND the reasoning effort from the \`[sidequest-route model=... effort=...]\` line in your spawn prompt, so NEVER write, quote, or echo such a line anywhere else. If the gateway reports a missing route marker, stop and report it — the orchestrator must redispatch. Refuse a batch whose tickets are stamped with different models or efforts: one spawn carries exactly one route marker._`;
}

// The dispatch defs use a safe frontmatter effort for internal non-marker calls.
function collapseEffortProse(body: string): string {
  return body
    .split('Executes one or more sidequest tickets at high reasoning effort.')
    .join('Executes one or more sidequest tickets at the reasoning effort set by the dispatch route marker.')
    .split('running at **high** reasoning effort')
    .join('running at the reasoning effort your dispatch route marker sets');
}

function renderDispatchAgent(_effort?: any) {
  return collapseEffortProse(renderExecAgent({
    name: stableDispatchName(),
    effort: 'high',
    modelId: DISPATCH_MODEL_ID,
    marker: MARKER,
    extraNote: dispatchNote(),
  }));
}

function renderReadOnlyDispatchAgent(_effort?: any, readOnlyDeniedTools?: any) {
  const readOnlyTools = resolveReadOnlyTools(readOnlyDeniedTools);
  return collapseEffortProse(renderExecAgent({
    name: stableReadOnlyDispatchName(),
    effort: 'high',
    modelId: DISPATCH_MODEL_ID,
    marker: MARKER,
    extraNote: `${dispatchNote()}${readOnlyNote()}`,
    tools: readOnlyTools.tools,
    disallowedTools: readOnlyTools.disallowedTools,
  }));
}

function renderReadOnlyClaudeAgent(effort?: any, readOnlyDeniedTools?: any) {
  const readOnlyTools = resolveReadOnlyTools(readOnlyDeniedTools);
  return renderExecAgent({
    name: stableReadOnlyClaudeName(effort),
    effort,
    marker: MARKER,
    extraNote: readOnlyNote(),
    tools: readOnlyTools.tools,
    disallowedTools: readOnlyTools.disallowedTools,
  });
}

// Appended to a runtime per-(model, effort) pin. Unlike the collapsed dispatch
// executors, this definition's own frontmatter IS the carriage for both halves,
// so marker-shaped text in the conversation is actively harmful: the gateway
// gives a marker precedence over output_config.effort (SQ-299), so one stray
// line would override the pinned effort with whatever it names.
function pinnedDispatchNote(apiModel?: any, effort?: any) {
  return `\n\n_This agent is the Sidequest executor for exactly one Codex route: its \`model: ${apiModel}\` frontmatter pins the published model id and its \`effort: ${effort}\` frontmatter rides the request as \`output_config.effort\`. Both halves are already set, so there is NO \`[sidequest-route ...]\` marker on this path: never write, quote, or echo a marker-shaped line anywhere, because the gateway gives a marker precedence over the pinned effort. Spawn it with the Agent \`model\` parameter omitted; any value there overrides the pin and sends the run to a Claude model instead. Refuse a batch whose tickets are stamped with different models or efforts: one spawn carries exactly one route._`;
}

function renderPinnedDispatchAgent(pin?: any) {
  const name = stablePinnedDispatchName(pin.token, pin.effort);
  return renderExecAgent({
    name,
    effort: pin.effort,
    modelId: pin.apiModel,
    marker: MARKER,
    extraNote: pinnedDispatchNote(pin.apiModel, pin.effort),
  });
}

function renderReadOnlyPinnedDispatchAgent(pin?: any, readOnlyDeniedTools?: any) {
  const readOnlyTools = resolveReadOnlyTools(readOnlyDeniedTools);
  const name = stableReadOnlyPinnedDispatchName(pin.token, pin.effort);
  return renderExecAgent({
    name,
    effort: pin.effort,
    modelId: pin.apiModel,
    marker: MARKER,
    extraNote: `${pinnedDispatchNote(pin.apiModel, pin.effort)}${readOnlyNote()}`,
    tools: readOnlyTools.tools,
    disallowedTools: readOnlyTools.disallowedTools,
  });
}

// One pin contributes two files: the write-capable executor and its read-only
// twin. dispatchReadOnly is a per-ticket property, so both must be registered
// ahead of knowing which a dispatch will ask for.
function dispatchPinSources(pins?: any, readOnlyDeniedTools?: any): Map<string, string> {
  const sources = new Map<string, string>();
  for (const pin of Array.isArray(pins) ? pins : []) {
    if (!pin || !pin.token || !pin.effort || !pin.apiModel) continue;
    try {
      sources.set(`${stablePinnedDispatchName(pin.token, pin.effort)}.md`, renderPinnedDispatchAgent(pin));
      sources.set(`${stableReadOnlyPinnedDispatchName(pin.token, pin.effort)}.md`, renderReadOnlyPinnedDispatchAgent(pin, readOnlyDeniedTools));
    } catch (_) {
      // A route whose published id yields no name-safe token cannot be pinned;
      // resolveExec already kept it on the marker carriage.
    }
  }
  return sources;
}

function configuredDispatchPinSources(opts?: SyncOptions & { project?: any }): Map<string, string> {
  let pins: any[] = [];
  try {
    pins = store.configuredDispatchPins(opts?.project ? { project: opts.project } : {}) || [];
  } catch (_) {
    return new Map<string, string>();
  }
  return dispatchPinSources(pins, opts?.readOnlyDeniedTools);
}

// Write a wanted definition set into `dir`, skipping files a user authored and
// comparing content so an unchanged pin never touches the file (a needless mtime
// bump re-triggers Claude Code's agent watcher every session).
function writeGeneratedAgents(dir: string, wanted: Map<string, string>): { written: number; unchanged: number } {
  let written = 0;
  let unchanged = 0;
  if (!wanted.size) return { written, unchanged };
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    return { written, unchanged };
  }
  for (const [filename, source] of wanted) {
    const filePath = path.join(dir, filename);
    let previous: string | null = null;
    try { previous = fs.readFileSync(filePath, 'utf8'); } catch (_) {}
    if (previous !== null && !hasStableMarker(previous)) { unchanged++; continue; }
    if (previous === source) { unchanged++; continue; }
    try {
      fs.writeFileSync(filePath, source);
      written++;
    } catch (_) {
      unchanged++;
    }
  }
  return { written, unchanged };
}

/**
 * Register the per-(model, effort) codex pins the configured taxonomy needs, and
 * retire recognized pins it no longer does. Runs at agentsync time (SessionStart
 * and the models CLI) so a pin is discoverable before the session's first
 * dispatch rather than racing the agent watcher.
 */
function syncDispatchPins(opts?: SyncOptions & { project?: any }): SyncResult {
  const dir = opts?.dir || dispatchPinsDir();
  const wanted = configuredDispatchPinSources(opts);
  const { written, unchanged } = writeGeneratedAgents(dir, wanted);
  let removed = 0;
  let existing: string[] = [];
  try {
    existing = fs.readdirSync(dir).filter((filename: string) => filename.toLowerCase().endsWith('.md'));
  } catch (_) {
    return { written, removed, unchanged };
  }
  for (const filename of existing) {
    if (wanted.has(filename) || !isDispatchPinFile(filename)) continue;
    const filePath = path.join(dir, filename);
    let source = '';
    try { source = fs.readFileSync(filePath, 'utf8'); } catch (_) { continue; }
    if (!hasStableMarker(source)) continue;
    try { fs.unlinkSync(filePath); removed++; } catch (_) {}
  }
  return { written, removed, unchanged };
}

/**
 * Write the pin a single prepared dispatch needs, if it is not already on disk.
 * Covers a ticket-level route override outside the configured taxonomy, which
 * agentsync-time registration cannot have anticipated. Waits for the agent
 * watcher only when it actually wrote something, so the common hot path (the pin
 * already registered at SessionStart) costs nothing.
 */
function ensureDispatchPin(ticket?: any, opts?: SyncOptions): SyncResult & { dir: string | null } {
  const empty = { written: 0, removed: 0, unchanged: 0, dir: null };
  let resolved: any = null;
  try { resolved = store.resolveExec(ticket?.model, ticket?.effort); } catch (_) { return empty; }
  if (!resolved || resolved.backend !== 'codex' || resolved.effortCarrier !== 'frontmatter' || !resolved.pinToken) return empty;
  const dir = opts?.dir || dispatchPinsDir();
  const wanted = dispatchPinSources([{
    token: resolved.pinToken,
    effort: resolved.effort,
    apiModel: resolved.pinnedModel,
    runsLabel: resolved.runsLabel,
  }], opts?.readOnlyDeniedTools);
  const { written, unchanged } = writeGeneratedAgents(dir, wanted);
  if (written) waitForNativeAgentReload((opts as any)?.waitMs);
  return { written, removed: 0, unchanged, dir };
}

function implementationExecutorSources(): Map<string, string> {
  const sources = new Map<string, string>();
  sources.set(`${stableDispatchName()}.md`, renderDispatchAgent());
  for (const effort of EXEC_EFFORTS) {
    sources.set(`${stableClaudeName(effort)}.md`, renderExecAgent({
      name: stableClaudeName(effort),
      effort,
      marker: MARKER,
    }));
  }
  return sources;
}

function bundledExecutorSources(readOnlyDeniedTools?: any): Map<string, string> {
  const sources = implementationExecutorSources();
  sources.set(`${DIAGNOSTIC_PROBE_NAME}.md`, renderDiagnosticProbe());
  sources.set(`${stableReadOnlyDispatchName()}.md`, renderReadOnlyDispatchAgent(undefined, readOnlyDeniedTools));
  for (const effort of EXEC_EFFORTS) {
    sources.set(`${stableReadOnlyClaudeName(effort)}.md`, renderReadOnlyClaudeAgent(effort, readOnlyDeniedTools));
  }
  return sources;
}

function refToken(ref?: any) {
  return String(ref || 'ticket').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'ticket';
}

// Turn a resolved runtime (resolveExec's runsModel / slug, e.g.
// "codex-gpt-5-6-luna" or the Claude alias "opus") into a filesystem-safe
// DISPLAY token for the agent name: drop the noisy "codex-" catalog prefix so
// the subagent card reads `gpt-5-6-luna`, and reduce to lowercase [a-z0-9-].
// Returns '' when there's no runtime to show.
function runtimeToken(runtime?: any) {
  return String(runtime || '')
    .toLowerCase()
    .replace(/^codex-/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Name the temporary native executor after the runtime it actually runs, so
// Claude Code's subagent card shows the model (e.g.
// sidequest-native-sq-198-gpt-5-6-luna) instead of a meaningless hex nonce. The
// name STAYS TEMP_PREFIX-prefixed so cleanupNativeAgents still finds it, and the
// runtime token is a display label only — routing ids stay neutral. A short hex
// nonce is appended only to break a same-runtime collision for the same ref
// (createNativeAgent supplies one when the base name is already on disk).
function nativeAgentName(ref?: any, runtime?: any, nonce?: any) {
  const ticket = refToken(ref);
  const token = runtimeToken(runtime);
  const base = token ? `${TEMP_PREFIX}${ticket}-${token}` : `${TEMP_PREFIX}${ticket}`;
  if (nonce == null || nonce === '') return base;
  const suffix = String(nonce).toLowerCase();
  if (!/^[a-z0-9]{6,32}$/.test(suffix)) throw new Error('native agent nonce must be 6-32 lowercase alphanumeric characters.');
  return `${base}-${suffix}`;
}

function temporaryAgentFile(name?: any, dir?: any) {
  if (!String(name || '').startsWith(TEMP_PREFIX)) {
    throw new Error('temporary agent name must use a Sidequest temporary prefix.');
  }
  return path.join(dir || dispatchPinsDir(), `${name}.md`);
}

function nativeAgentSource(spec?: any) {
  const tools = Array.isArray(spec.tools) && spec.tools.length ? spec.tools : ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'SendMessage'];
  if (!tools.every((tool: any) => /^[A-Za-z][A-Za-z0-9:_-]*$/.test(String(tool)))) throw new Error('native agent tools must be valid tool names.');
  const model = String(spec.modelId || '').trim();
  const effort = String(spec.effort || '').trim();
  const runtime = String(spec.runtime || spec.runsModel || '').trim();
  const description = String(spec.description || 'Sidequest ticket executor.').replace(/\s+/g, ' ').trim();
  if (!description) throw new Error('native agent description is required.');
  if (!model || /[\r\n]/.test(model)) throw new Error('native agent model id is required and must be one line.');
  if (!NON_MAX_EFFORTS.includes(effort)) throw new Error(`native agent effort must be one of: ${NON_MAX_EFFORTS.join(', ')}.`);
  if (!runtime || /[\r\n]/.test(runtime)) throw new Error('native agent runtime must be a concrete one-line model identifier.');
  const session = String(spec.sessionId || '').replace(/[\r\n]/g, '');
  return [
    '---',
    `name: ${spec.name}`,
    `description: ${JSON.stringify(description)}`,
    `model: ${model}`,
    `effort: ${effort}`,
    `tools: ${tools.join(', ')}`,
    'permissionMode: bypassPermissions',
    '---',
    TEMP_MARKER,
    `<!-- sidequest-native-session: ${session} -->`,
    `<!-- sidequest-native-runtime: ${runtime} -->`,
    'You are a temporary Sidequest executor. Follow the exact task prompt from your parent. Stay within its ticket scope, verify the requested behavior, and report concise evidence. The parent owns orchestration. Before ending after success or failure, run the cleanup command supplied in your task prompt.',
    '',
  ].join('\n');
}

// Claude Code sees user-scoped agent definitions without a plugin rebuild. The
// short synchronous debounce lets its watcher register the new definition before
// the caller invokes Agent; tests pass waitMs: 0.
function waitForNativeAgentReload(waitMs?: any) {
  const ms = Number.isFinite(Number(waitMs)) ? Math.max(0, Number(waitMs)) : 175;
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function commentBody(comment?: any) {
  return comment && Object.hasOwn(comment, 'body') ? String(comment.body) : String(comment || '');
}

function commentPacketEntry(comment?: any, index?: any) {
  return [
    `### Comment ${Number(index) + 1}`,
    `Author: ${comment && comment.by ? comment.by : 'unknown'}`,
    `Kind: ${comment && comment.kind ? comment.kind : 'comment'}`,
    `Recorded: ${comment && comment.at ? comment.at : '(timestamp unavailable)'}`,
    'Body:',
    commentBody(comment),
  ].join('\n');
}

function ticketDescriptionPacket(description?: any) {
  return String(description || '(No additional description was recorded.)');
}

function ticketCommentsPacket(comments?: any) {
  if (!Array.isArray(comments) || !comments.length) return '(No ticket comments were recorded.)';
  return comments.map((comment: any, index: number) => commentPacketEntry(comment, index)).join('\n\n');
}

function ticketAssetsPacket(ticket?: any, slug?: any) {
  const assets = Array.isArray(ticket && ticket.assets) ? ticket.assets : [];
  if (!assets.length) return '(No attachments were recorded.)';
  if (!slug) return assets.map((asset: any) => `- WARNING: attachment "${asset}" cannot be resolved because the ticket project is unavailable. Report this blocker before implementation.`).join('\n');
  return assets.map((asset: any) => {
    const absolutePath = path.resolve(store.assetPath(slug, ticket.id, asset));
    try {
      const stat = fs.statSync(absolutePath);
      fs.accessSync(absolutePath, fs.constants.R_OK);
      if (!stat.isFile()) throw new Error('not a file');
      return `- \`${absolutePath}\`\n  Inspect this attachment before implementation.`;
    } catch (_) {
      return `- WARNING: attachment \`${absolutePath}\` is missing or unreadable. Report this blocker before implementation.`;
    }
  }).join('\n');
}

// One line, never the body: a briefing gains only the absolute path (SQ-1015).
// Do not inline the plan content here at any size, and do not add a "small
// plans can be inlined" threshold — that recreates the eager-injection
// problem this replaces and gives authors a size to write to.
function planDocumentPacket(ticket?: any, slug?: any) {
  if (!ticket || !slug) return null;
  const plan = store.ticketPlanInfo(slug, ticket.id || ticket.ref);
  if (!plan) return null;
  const planPath = path.resolve(plan.path);
  return `Plan document: \`${planPath}\` (revision ${plan.revision}, ${plan.by}, ${plan.at}). Read it with \`Read\` and offset/limit on demand; it is never inlined here.`;
}

function experimentCheckoutTarget(ticket?: any) {
  const round = Number(ticket?.dispatch?.launchSeq);
  return Number.isInteger(round) && round > 1
    ? `refs/sidequest/${ticket.ref}/r${round - 1} (continue from the prior round)`
    : 'base (fresh direction)';
}

function experimentLogPacket(ticket?: any, slug?: any) {
  if (!ticket || !slug) return null;
  const experiment = store.experimentPacket(slug, ticket.id || ticket.ref);
  if (!experiment) return null;
  const storedPath = String(experiment.path || '').trim();
  if (!storedPath) return null;
  const logPath = path.resolve(storedPath);
  return [
    'Read the full log at ' + logPath + ' before the first edit.',
    'Round checkout target: ' + experimentCheckoutTarget(ticket) + '.',
    String(experiment.packet || ''),
  ].join('\n\n');
}

function ticketRouteMarker(ticket?: any) {
  const resolved = store.resolveExec(ticket.model, ticket.effort);
  if (!resolved || resolved.backend !== 'codex' || !resolved.dispatchModel) return null;
  // Under frontmatter carriage the pinned definition carries both halves. Emitting
  // a marker anyway would hand the gateway a SECOND, authoritative carriage (SQ-299
  // gives the marker precedence over output_config.effort), so the pin's effort
  // would be silently overridden by the stripped marker id.
  if (resolved.effortCarrier === 'frontmatter') return null;
  return routeMarker(resolved.dispatchModel, ticket.effort);
}

function ticketCloseout(ticket?: any) {
  const resolved = store.resolveExec(ticket.model, ticket.effort);
  const effort = resolved && (resolved.effort || ticket.effort);
  if (!resolved || !effort) return null;
  if (store.sharedTreeArtifactMode(ticket)) {
    const root = ticket.dispatch.artifactRoot;
    const scope = ticket.dispatch.artifactScope;
    return `Closeout: this prepared shared-tree artifact dispatch may write only ${scope} inside approved artifact root ${root}. The shared checkout is the dispatch contract, so do not require a linked worktree. Close with done --model ${resolved.runsModel} --effort ${effort}, include the full final report in its completion comment, and do not commit or submit. Then stop without a routine SendMessage.`;
  }
  if (ticket?.dispatch?.workingTreeDelivery === true) {
    return `Closeout: this prepared shared-tree dispatch has a working-tree deliverable. Pre-existing dirty or staged paths were recorded at dispatch; leave them untouched and continue with the declared scope. Sidequest compares post-baseline path identities at closeout and names unchanged inherited paths separately from newly changed paths. Do not commit or submit. After the final declared-scope edit, run the pinned verify-capture wrapper so it records the final working-tree candidate, then close with done --model ${resolved.runsModel} --effort ${effort}. Include changed paths and verification evidence in the completion comment. Then stop without a routine SendMessage.`;
  }
  if (ticket?.dispatch?.readonly === true) {
    return `Closeout: this prepared dispatch is read-only. Close with done --model ${resolved.runsModel} --effort ${effort} and include the full final report in its completion comment. Do not commit or submit. Then stop without a routine SendMessage.`;
  }
  return `Closeout: this prepared dispatch is write-capable. Commit scoped repo changes, then put the full final report in submit.body with the commit hash and verification execution evidence: changed behavior, named assertion, and empty-state proof for acquisition, install, download, or cache work. A clean declared scope whose ticket explicitly sets externalDeliverable:true closes through done only after the pinned verify-capture wrapper records the current dispatch attempt and revision; include the full final report in its completion comment. Do not post a separate pre-submit final-report comment. Submit writes the short terminal submission marker; do not repeat the report in another comment. Then stop without a routine SendMessage.`;
}

function continuationResumeDecision(continuation?: any) {
  if (!continuation?.lease) return { allowed: false, reason: 'the continuation has no immutable worktree lease.' };
  try {
    const observedRevision = execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd: continuation.lease.observedWorktree,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return worktreeResumeDecision(createWorktreeLease({ ...continuation.lease, observedRevision }));
  } catch (_) {
    return { allowed: false, reason: 'the retained worktree revision could not be observed.' };
  }
}

// EnterWorktree only accepts worktrees under `<repo>/.claude/worktrees`, which the harness owns, and a
// board-retained worktree lives under the Sidequest home. Those are different trees and nothing reconciles
// them, so the old instruction to enter one failed on every continuation for every ticket, and two
// executors released without doing any work after being handed a contract they could not follow (SQ-2183).
// Nothing actually needed the cwd to move: the claim binds this ticket to the retained worktree, so writes
// there are authorized, and the shared-checkout git guard only refuses mutations aimed at the shared root.
function retainedWorktreeAccess(worktree: string): string[] {
  return [
    `Work in that retained worktree by absolute path, and do NOT call EnterWorktree: it only accepts worktrees under \`<repo>/.claude/worktrees\`, so it can never enter a board-retained one.`,
    `Run git there as \`git -C ${worktree} <command>\`, and give Edit and Write absolute paths under it. Your own working directory stays the shared checkout, where mutating git is refused by design.`,
  ];
}

function ticketContinuationPacket(ticket?: any) {
  const continuation = ticket?.dispatch?.continuation;
  const resume = continuationResumeDecision(continuation);
  if (continuation?.mode === 'retained_worktree_resume' && continuation.sourceWorktree && continuation.commit && resume.allowed) {
    const branch = continuation.sourceBranch || '(detached HEAD)';
    return [
      'Continuation handoff:',
      `The previous executor released this same ticket from retained worktree ${continuation.sourceWorktree}.`,
      `Previous branch: ${branch}`,
      `Checkpoint commit: ${continuation.commit}`,
      ...retainedWorktreeAccess(continuation.sourceWorktree),
      `Before any other work, verify \`git -C ${continuation.sourceWorktree} rev-parse HEAD\` equals \`${continuation.commit}\` and continue from that checkpoint.`,
      'The board binds this ticket to the retained worktree at claim time, so that tree is the only place your writes are authorized.',
      'Do not cherry-pick the checkpoint or rediscover the checkpointed work.',
    ].join('\n');
  }
  if (continuation?.mode === 'dirty_worktree_resume' && continuation.sourceWorktree && continuation.commit && resume.allowed) {
    return [
      'Continuation handoff:',
      `The previous executor released this same ticket with uncommitted work in retained worktree ${continuation.sourceWorktree}.`,
      `Recorded HEAD: ${continuation.commit}`,
      ...retainedWorktreeAccess(continuation.sourceWorktree),
      `Before any other work, verify \`git -C ${continuation.sourceWorktree} rev-parse HEAD\` equals \`${continuation.commit}\` and that \`git -C ${continuation.sourceWorktree} status --porcelain\` still lists the retained changes.`,
      'Those changes were never committed and never stashed, so that worktree is the only copy anywhere. Preserve them and continue from them.',
      'The board binds this ticket to the retained worktree at claim time, so that tree is the only place your writes are authorized.',
    ].join('\n');
  }
  if (continuation && !resume.allowed) return `Continuation fallback: the retained worktree lease refused resume (${resume.reason}). This dispatch uses a fresh worktree.`;
  const fallback = ticket?.dispatch?.continuationFallback;
  if (!fallback?.reason) return null;
  const replay = Array.isArray(fallback.commits) && fallback.commits.length
    ? ` After claiming and before any other work, run \`git cherry-pick ${fallback.commits.join(' ')}\`. If the cherry-pick fails, stop and report the failure. Do not rediscover or rewrite the checkpointed work.`
    : '';
  const cause = String(fallback.cause || '').trim();
  const evidence = cause ? ` Validation evidence: ${cause}.` : '';
  return `Continuation fallback: the previous released worktree was not carried (${String(fallback.reason).replace(/_/g, ' ')}). This dispatch uses a fresh worktree.${fallback.sourceWorktree ? ` Previous worktree: ${fallback.sourceWorktree}.` : ''}${evidence}${replay}`.trim();
}

function ticketWorktreeSync(ticket?: any, projectPath?: any) {
  const dispatch = ticket?.dispatch;
  const root = String(projectPath || '').trim();
  const target = dispatch?.integrationTarget;
  const commit = String(dispatch?.baseCommit || '').trim();
  if (dispatch?.sharedTree !== false || !root) return null;
  // A review's baseline is its candidate, and it used to get no synchronization line at all: the only emitter
  // required an integrationTarget, and a readonly dispatch never has one, because `readonly` alone makes
  // isolatedRepositoryDispatch false where that target is chosen. So the reviewer kept whatever commit the
  // harness gave its worktree, ran the wrong tree's suite, and rejected a candidate whose own suite passed
  // (SQ-2124, SQ-2203). Preparation has already resolved this commit in the project checkout, and a linked
  // worktree shares that object database, so the candidate is reachable without a fetch.
  const reviewCandidate = dispatch?.reviewTarget?.candidate;
  if (reviewCandidate?.source === 'git' && commit) {
    return [
      `Candidate synchronization (run before any review work): the commit under review is ${commit}.`,
      `Check \`git rev-parse HEAD\`; if it differs, run \`git checkout --detach ${commit}\` and check again.`,
      'No fetch is needed: this worktree shares the project repository\'s object database.',
      `If that checkout fails, stop and report that the candidate is not present in this worktree. Do not review what the worktree happens to hold: a baseline suite plus \`git show\` is not a review of ${commit}.`,
      `A review also ENDS on its candidate: leave HEAD at ${commit}, because the board reads this worktree's revision when you close and refuses a verdict formed on a different tree. Comparing against the integration branch never needs HEAD to move, so use \`git diff ${commit}...main\` or \`git show\` instead of checking anything else out.`,
    ].join(' ');
  }
  // SQ-286. A ticket that names its base forks that commit, not the integration target, so the generic
  // line below (fetch the integration branch, reset to its commit) would be correct only by coincidence.
  // Preparation resolved the commit in the project checkout, whose object database this worktree shares.
  const namedBase = dispatch?.baseRef;
  if (namedBase?.ref && namedBase.commit === commit && !dispatch?.continuation?.mode) {
    return [
      `Worktree synchronization (run before work): this ticket names base ref ${namedBase.ref}, so this worktree must start from ${commit}, not from the integration target.`,
      `Check \`git merge-base --is-ancestor ${commit} HEAD\`. If it fails, run \`git reset --hard ${commit}\`; no fetch is needed, because this worktree shares the project repository's object database.`,
      'If resetting fails, stop and report it instead of working from the integration target.',
    ].join(' ');
  }
  if (!target || !commit) return null;
  const branch = String(target.mode === 'remote' ? `refs/remotes/origin/${target.branch}` : target.branch || '').trim();
  if (!branch) return null;
  const continuation = dispatch?.continuation;
  const checkpointBase = String(continuation?.baseCommit || '').trim();
  const checkpoint = continuation?.mode === 'retained_worktree_resume' && checkpointBase && continuation.commit;
  // SQ-520: the rebase rewrites the checkpoint that refs/sidequest/<ref> names, and nothing is left
  // for the board commit tool to commit, so the briefing says how that ref follows the rebased tip.
  const ticketRef = String(ticket?.ref || '').trim();
  const pinnedRef = ticketRef ? `refs/sidequest/${ticketRef}` : 'refs/sidequest/<ref>';
  const rebasedPinNote = `After a clean rebase, ${pinnedRef} still names the pre-rebase checkpoint; leave it alone. Run the pinned verify-capture wrapper on the rebased HEAD and submit that HEAD: submit repins ${pinnedRef} to it because it carries the checkpoint's changes unchanged and has a passed capture. Commits you add on top are followed the same way.`;
  if (checkpoint) {
    return [
      `Worktree synchronization (run before work): check \`git merge-base --is-ancestor ${commit} HEAD\`.`,
      `If it fails, run \`git fetch ${quotedShellArgument(root)} ${quotedShellArgument(branch)}\` then \`git rebase --onto ${commit} ${checkpointBase}\`.`,
      'If the rebase conflicts, stop and report the conflict. Do not reset the retained checkpoint or resolve toward either side.',
      rebasedPinNote,
    ].join(' ');
  }
  // This mode exists ONLY because the retained worktree holds uncommitted work (see dispatch.ts, where a
  // dirty status with no commits produces it), so the discard below would destroy the very thing the
  // continuation was created to resume. An executor followed the discard wording as far as reading it and
  // stopped to ask rather than lose 11 uncommitted files (SQ-2180).
  if (continuation?.mode === 'dirty_worktree_resume') {
    if (!checkpointBase) {
      return [
        `Worktree synchronization (run before work): this worktree holds uncommitted work retained from the previous attempt. Check \`git merge-base --is-ancestor ${commit} HEAD\` and change nothing if it passes.`,
        'If it fails, stop and report that the retained base was not recorded. Do not move the base or discard anything: the retained changes exist nowhere else.',
      ].join(' ');
    }
    return [
      `Worktree synchronization (run before work): this worktree holds uncommitted work retained from the previous attempt. Check \`git merge-base --is-ancestor ${commit} HEAD\` and change nothing if it passes.`,
      `If it fails, preserve before moving: commit every retained change on this worktree's own branch with \`git add -A && git commit\`, confirm \`git status --porcelain\` is empty and \`git show --stat HEAD\` lists every file you expected, then run \`git fetch ${quotedShellArgument(root)} ${quotedShellArgument(branch)}\` and \`git rebase --onto ${commit} ${checkpointBase}\`.`,
      'Never check out or discard over the retained changes, and never use `git stash`: the stash stack is shared across worktrees and concurrent sessions on this machine, so a pop can take an entry that is not yours.',
      'Rebase, never merge. Cutting a release deletes the `.release/unreleased/*.md` fragments it consumed, and merging an older base forward resurrects them, which re-ships changelog entries for already-released work.',
      'If the commit, the rebase, or either verification fails, stop and report it rather than moving the base with unpreserved work in the tree.',
      `If ${pinnedRef} exists, a clean rebase leaves it on the pre-rebase commit; leave it alone. Capture the rebased HEAD and submit it, and submit repins ${pinnedRef} to it when it carries that commit's changes unchanged or descends from it.`,
    ].join(' ');
  }
  return [
    `Worktree synchronization (run before work): check \`git merge-base --is-ancestor ${commit} HEAD\`.`,
    `If it fails, run \`git fetch ${quotedShellArgument(root)} ${quotedShellArgument(branch)}\` then \`git reset --hard ${commit}\`.`,
    'If fetching or resetting fails, stop and report the failure instead of working from the stale base.',
  ].join(' ');
}

function storyContractPacket(ticket?: any, slug?: any) {
  const snapshot = ticket && ticket.dispatch && ticket.dispatch.storyContract
    ? ticket.dispatch.storyContract
    : store.storyExecutionContract(ticket && ticket.storyId ? store.getStory(slug, ticket.storyId) : null);
  if (!snapshot || !snapshot.body) return null;
  return `## Story execution contract (revision ${Number(snapshot.revision) || 1})\n${snapshot.body}`;
}

function ticketContractsPacket(ticket?: any) {
  const contracts = store.normalizeContracts(ticket && ticket.contracts);
  const entries = [
    ...contracts.produces.map((name?: any) => `- produces: ${name}`),
    ...contracts.changes.map((name?: any) => `- changes: ${name}`),
    ...contracts.consumes.map((name?: any) => `- consumes: ${name}`),
  ];
  if (ticket && ticket.contractWaiver) entries.push('- reviewed waiver: true');
  return entries.length ? entries.join('\n') : '(No contract metadata was recorded.)';
}

function ticketReadinessContractPacket(ticket?: any, slug?: any) {
  if (!ticket || !slug) return '(No contract-edge sequencing applies.)';
  const dependencies = store.readyWaveDependencies(slug).filter((edge?: any) => edge.before === ticket.ref || edge.after === ticket.ref);
  return dependencies.length
    ? dependencies.map((edge?: any) => `- ${edge.reason}`).join('\n')
    : '(No contract-edge sequencing applies.)';
}

function findingCheckpointPacket(ticket?: any) {
  const category = ticket?.category || {};
  const categoryText = [ticket?.categoryId, category.id, category.name].filter(Boolean).join(' ');
  const readOnly = ticket?.dispatch?.readonly === true;
  const artifactMode = store.sharedTreeArtifactMode(ticket);
  const analysis = /\b(?:analysis|research|investigation)\b/i.test(categoryText);
  if (!readOnly && !analysis) return null;
  const durableArtifact = artifactMode
    ? 'This shared-tree artifact dispatch may write only its declared artifact scope; board comments hold its findings.'
    : readOnly
      ? 'This is a read-only dispatch, so board comments are its only durable artifact.'
      : 'This is analysis, research, or investigation work.';
  return `${durableArtifact} Post each substantive intermediate finding as a ticket comment when it lands, including after a theory pass, a measurement, or a reproduction. Record findings only, not a progress diary. If the run dies, it should lose at most the current step, not the whole investigation.`;
}

// An executor cannot tell an isolated tree from the shared checkout by looking
// at its file paths, and the one place that knows the dispatch asked for
// isolation is this packet. Resume is the trap: the harness discards an
// unchanged worktree when its agent stops, so an executor that pauses for a
// scope request before its first edit comes back in the shared checkout with no
// warning (SQ-825, 2026-07-24).
function ticketWorktreeIdentity(ticket?: any, projectPath?: any) {
  const dispatch = ticket?.dispatch;
  const root = String(projectPath || '').trim();
  if (!dispatch || !root || dispatch.sharedTree == null) return null;
  const sharedTree = dispatch.sharedTree === true;
  const continuationWorktree = dispatch.continuation?.sourceWorktree;
  const worktree = sharedTree ? root : String(continuationWorktree || dispatch.worktree || '').trim();
  if (!worktree) return null;
  const gitDir = sharedTree
    ? path.join(root, '.git')
    : String(dispatch.worktreeGitDirectory || '').trim() || '(recorded Git directory unavailable)';
  const identity = `Worktree identity: ${sharedTree ? 'shared tree' : 'linked worktree'}\nPath: ${worktree}\nGit dir: ${gitDir}`;
  if (!sharedTree) return identity;
  return [
    identity,
    `Dispatch admission verified the spawning runtime was rooted in ${root}.`,
    'Claim before writing. The claim hook binds this runtime agent id; if the write guard says the claim is unbound, stop and report it because redispatch alone does not repair that state.',
    `Before any git or file operation, confirm \`git rev-parse --show-toplevel\` prints \`${root}\`.`,
    'If it differs, stop and report to the orchestrator. Do not release or write anything in the wrong tree.',
  ].join('\n');
}

function ticketReadOnlyScratchSpace(ticket?: any) {
  if (ticket?.dispatch?.readonly !== true) return null;
  return 'Read-only dispatch: keep temporary files in the session scratchpad, outside every repository worktree, inside the per-dispatch scratch directory named below. The scratchpad is not a durable ticket artifact. With no Write tool, write scratch and evidence files through Bash: a heredoc or printf redirected into the scratchpad or the board verification directory is allowed; only a heredoc that carries a git invocation is refused.';
}

function ticketIsolationContract(ticket?: any, projectPath?: any) {
  if (!ticket || !ticket.dispatch || ticket.dispatch.sharedTree !== false) return null;
  const root = String(projectPath || '').trim() || '<board project path>';
  const dispatch = ticket.dispatch;
  const continuationWorktree = String(dispatch.continuation?.sourceWorktree || '').trim();
  const expected = continuationWorktree || String(dispatch.worktree || '').trim() || '(immutable worktree binding unavailable; writes will be refused)';
  return [[
    'Worktree isolation contract: this dispatch runs in its own linked worktree, never in the shared checkout.',
    'A heredoc that carries a git invocation is refused in an isolated worktree; run git as plain, separate commands, or Write the script to your scratchpad and run it by path. A heredoc with no git invocation is allowed.',
    `Expected worktree root: ${expected}`,
    'Confirm it before your first write, and again after any resume from a coordinator message: `git rev-parse --git-dir` must differ from `git rev-parse --git-common-dir`.',
    `If they match you are in the shared checkout ${root}. Stop. Write nothing, tell the orchestrator this ticket lost its worktree and needs re-dispatch, and name any work you already have staged there so it can be committed out of the shared tree rather than lost.`,
  ].join('\n')];
}

// The dependent-consumption half of SQ-1015: a blocks/blocked-by edge is the
// whole point of planning (the linked ticket's plan is upstream context), and
// it was previously 0% delivered — a link rendered as a bare ref with nothing
// else. `related` links are excluded; they carry no ordering relationship.
const DEPENDENCY_LINK_TYPES = new Set(['blocks', 'blocked-by']);

function linkedPlanSuffix(link?: any, slug?: any) {
  if (!slug || !link || !DEPENDENCY_LINK_TYPES.has(String(link.type))) return '';
  const plan = link.ref ? store.ticketPlanInfo(slug, link.ref) : null;
  return plan ? ` (plan: ${path.resolve(plan.path)})` : '';
}

function capturedVerifyCommand(verify?: any, ticketRef?: any, project?: any) {
  const command = String(verify || '').trim();
  if (!command) return '';
  const encoded = Buffer.from(command, 'utf8').toString('base64');
  const captureScript = path.join(__dirname, 'verify-capture.js');
  const target = String(ticketRef || '').trim() && String(project || '').trim()
    ? ` --project ${JSON.stringify(String(project))} --ticket ${JSON.stringify(String(ticketRef))}`
    : '';
  return `node "${captureScript}" --base64 ${encoded}${target}`;
}

function ticketEvidenceGuidance(ticket?: any) {
  const directory = String(ticket?.dispatch?.evidenceDirectory || '').trim();
  if (!directory) return null;
  return `Verification evidence: write screenshots, HTML dumps, and probe output to ${directory}. It is board-owned and excluded from ticket scope and delivery; the active owner and its admitted helpers can write it without a scope request. Reference it from the ticket thread or submission report. Do not write verification evidence anywhere in the repository worktree or integration target.`;
}

function dispatchUncertaintyPacket(ticket?: any, slug?: any) {
  const warnings = store.dispatchUncertaintyWarnings(ticket, slug);
  if (!warnings.length) return null;
  return `Flagged uncertainty:\n${warnings.map((warning: any) => `- ${warning}`).join('\n')}`;
}

function storySnapshot(ticket?: any, slug?: any) {
  const dispatch = ticket?.dispatch;
  const hasFrozenSnapshot = !!dispatch && Object.prototype.hasOwnProperty.call(dispatch, 'storyContract');
  const snapshot = hasFrozenSnapshot
    ? dispatch.storyContract
    : store.storyExecutionContract(ticket?.storyId ? store.getStory(slug, ticket.storyId) : null);
  const story = ticket?.storyId && slug ? store.getStory(slug, ticket.storyId) : null;
  return {
    body: String(snapshot?.body || ''),
    revision: Number(snapshot?.revision) || 1,
    story: String(story?.ref || ticket?.storyId || ''),
    frozenAbsent: hasFrozenSnapshot && snapshot == null,
  };
}

function storyDecisionLogSnapshot(ticket?: any, slug?: any) {
  const revision = Number(ticket?.dispatch?.storyLogRevision);
  if (!Number.isInteger(revision) || revision < 0 || !ticket?.storyId || !slug) return null;
  const story = store.getStory(slug, ticket.storyId);
  const entries = story
    ? store.storyDecisionLog(story, { full: true }).entries.filter((entry: any) => Number(entry.seq) <= revision)
    : [];
  return { revision, story: String(story?.ref || ticket.storyId), entries };
}

function storyDecisionLogProjectionBody(snapshot?: any) {
  if (!snapshot) return '';
  const entries = snapshot.entries || [];
  const countLabel = `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`;
  return [
    `## Story decision log (${snapshot.story}, ${countLabel} through #${snapshot.revision})`,
    'Pinned at dispatch preparation. The contract above outranks these.',
    ...entries.map((entry: any) => `- #${entry.seq} ${entry.kind} (${entry.ref || 'orchestrator'}, ${entry.by}): ${entry.text}`),
  ].join('\n');
}

function storyContractProjectionBody(snapshot?: any) {
  if (snapshot.frozenAbsent) return '## Story execution contract\nFrozen dispatch snapshot contains no contract.';
  return `## Story execution contract (revision ${snapshot.revision})\n${snapshot.body}`;
}

// SQ-350: comment bodies are the one briefing section that grows with every attempt on a
// ticket (each release, handback, and finding lands here), so it is the only one held to a
// byte budget. The newest bodies are inlined until the budget is spent; the newest is always
// inlined whole, however large, because it is the freshest handoff. Older bodies are replaced
// by a durable `comments` retrieval handle that context_page resolves against the live
// comment, so nothing is lost, only deferred until the executor decides it needs it.
const BRIEFING_COMMENT_BODY_BUDGET_BYTES = 16 * 1024;

function briefingCommentRetrieval(comment?: any, slug?: string, ref?: string) {
  const id = comment && comment.id ? String(comment.id) : '';
  if (!slug || !ref || !id) return null;
  const body = commentBody(comment);
  return contextRetrieval({
    tool: 'comments',
    project: slug,
    kind: 'body',
    field: 'comments.body',
    position: id,
    revision: contextRevision(body),
    reason: 'elided',
    selector: { ref, comment: id },
  });
}

function deferredCommentBody(comment?: any, bytes?: number, slug?: string, ref?: string) {
  const retrieval = briefingCommentRetrieval(comment, slug, ref);
  const lead = `(Body deferred by the ${BRIEFING_COMMENT_BODY_BUDGET_BYTES}-byte briefing comment budget: ${bytes} bytes.`;
  if (retrieval) return `${lead} Fetch it with ${retrieval.tool}(${JSON.stringify(retrieval.arguments)}).)`;
  return `${lead} Fetch it with comments(${JSON.stringify({ ref: ref || '<ticket ref>', full: true })}).)`;
}

function briefingCommentBody(comments?: any, slug?: string, ref?: string) {
  const entries = Array.isArray(comments) ? comments.slice().reverse() : [];
  if (!entries.length) return '(No ticket comments were recorded.)';
  let spent = 0;
  let deferred = 0;
  const rendered = entries.map((comment: any, index: number) => {
    const body = commentBody(comment);
    const bytes = Buffer.byteLength(body, 'utf8');
    const inline = index === 0 || spent + bytes <= BRIEFING_COMMENT_BODY_BUDGET_BYTES;
    if (inline) spent += bytes;
    else deferred += 1;
    return [
      `### Comment ${entries.length - index}`,
      `Author: ${comment.by || 'unknown'}`,
      `Kind: ${comment.kind || 'comment'}`,
      `Recorded: ${comment.at || '(timestamp unavailable)'}`,
      'Body:',
      inline ? body : deferredCommentBody(comment, bytes, slug, ref),
    ].join('\n');
  });
  const budgetNote = deferred
    ? [`${deferred} older comment ${deferred === 1 ? 'body is' : 'bodies are'} deferred to keep this section within ${BRIEFING_COMMENT_BODY_BUDGET_BYTES} bytes; ${deferred === 1 ? 'its' : 'each'} retrieval call is printed in place. Fetch one only when the newer comments do not already answer what you need.`]
    : [];
  return ['## Newest ticket evidence and comments (newest first)', ...budgetNote, ...rendered].join('\n\n');
}

// SQ-223: an orchestrator can amend a live dispatch's verify after the executor has read
// its briefing. The command and wrapper this briefing prints are the current pin; the
// notice says so explicitly, and names what was superseded, so an executor comparing an
// earlier briefing against this one reads a recorded amendment, not a contradiction.
function dispatchVerifyAmendmentNotice(ticket?: any) {
  const state = ticket?.dispatch;
  const trail = state && !state.terminalAt && Array.isArray(state.verificationAmendments) ? state.verificationAmendments : [];
  const latest = trail[trail.length - 1];
  if (!latest) return '';
  const by = String(latest.by || '').trim();
  const at = String(latest.at || '').trim();
  const current = String(state.verificationRequirement?.command || '').trim();
  const superseded = [...new Set(trail.map((entry: any) => String(entry?.oldCommand || '').trim()).filter((command: string) => command && command !== current))];
  const when = [at, by ? `by ${by}` : ''].filter(Boolean).join(', ');
  return `Verify amended after this dispatch was prepared${when ? ` (${when})` : ''}: the pinned command and wrapper invocation above are current. A briefing or wrapper invocation copied before the amendment is stale, and a capture of a superseded command is refused. Superseded: ${superseded.length ? superseded.map((command) => JSON.stringify(command)).join(', ') : '<none recorded>'}.`;
}

// SQ-333: an executor picks its verification strategy early and has already paid for that choice
// by the time a later line of the briefing lands. The pinned verifier used to sit mid-way down the
// safety section, below the claim call, the worktree identity and the isolation contract, so an
// Opus dispatch on SQ-32 ran two full suites, over an hour of them with one killed by its own phase
// budget, ahead of an eight-second pinned gate that was the only run `submit` would accept. The
// content was never missing; its placement was. The gate now leads the briefing, states that it is
// THE gate rather than one option among several, states that a broader suite alongside it is wasted
// work rather than extra rigour, and states that the wrapper's recorded capture is the verdict so a
// miswritten output grep cannot pass a red run off as green.
function verificationGateBody(ticket?: any, project?: any) {
  const pinnedRequirement = ticket?.dispatch?.verificationRequirement || ticket?.lifecycleAttempt?.verificationRequirement || null;
  const recordedVerifier = String(ticket?.executorVerify || '').trim();
  const hasLegacyRequirement = Boolean(recordedVerifier || String(ticket?.executorAttestationArtifact || '').trim());
  const requirement = pinnedRequirement || verificationRequirement({
    kind: hasLegacyRequirement ? ticket?.executorVerifyKind : 'custom',
    evidence: recordedVerifier || 'No exact verifier was recorded.',
    command: recordedVerifier,
    artifact: ticket?.executorAttestationArtifact,
  });
  const verifierPrefix = pinnedRequirement ? 'Pinned verifier' : 'Legacy verifier';
  const verifierKind = requirement.kind;
  const verifierArtifact = requirement.artifact || ticket?.executorAttestationArtifact;
  const verifierEvidence = requirement.evidenceContract;
  const verify = verifierKind === 'attestation'
    ? `${verifierPrefix}: attestation. Record actual evidence for ${verifierArtifact || 'the declared artifact'}.`
    : verifierKind === 'manual'
      ? `${verifierPrefix}: manual. Record evidence matching: ${verifierEvidence}.`
      : requirement.command
        ? `${verifierPrefix}: ${verifierKind}. Command: ${requirement.command}`
        : `${verifierPrefix}: ${verifierKind}. Evidence contract: ${verifierEvidence}`;
  const verifierCommand = requirement.command || '';
  const amendmentNotice = pinnedRequirement ? dispatchVerifyAmendmentNotice(ticket) : '';
  const evidenceGuidance = ticketEvidenceGuidance(ticket);
  const highStakes = ticket?.highStakes
    ? [
      'High-stakes verification:',
      'Enumerate and check EVERY consumer of each changed surface. Run every affected consumer suite, including dashboard build/tests when board payloads change. A review-audit pass is mandatory before integration. These runs are in addition to the pinned gate above, never instead of it.',
    ]
    : [];
  return [
    '## Verification gate: read this before choosing how to verify',
    verifierCommand
      ? 'One pinned command verifies this ticket. Decide nothing about verification until you have read this section, and run no broader suite ahead of it.'
      : 'This ticket has one pinned verification contract. Decide nothing about verification until you have read this section, and record evidence against that contract rather than against a suite you picked yourself.',
    verify,
    amendmentNotice,
    verifierCommand
      ? 'Run it through ' + capturedVerifyCommand(verifierCommand, ticket?.ref, project) + ' --detach in the FOREGROUND with an explicit generous timeout of up to 600000 ms; this is the pinned verifier. A successful wrapper run records its completed capture identity against this ticket and the checked Git revision, and submit refuses prose or a retyped command without that matching record. '
        + (ticket?.dispatch?.sharedTree === false && ticket?.dispatch?.workingTreeDelivery !== true
          ? 'This dispatch is isolated, so the wrapper runs in and records your bound worktree whatever directory you start it from, and it refuses before running anything while that worktree has uncommitted changes: commit the candidate with the board commit tool first, then run the wrapper. '
          : '')
        + 'A backgrounded verify\'s completion does not wake you, so going idle on it parks the claim indefinitely. --detach runs the capture in its own process group under its own budget, so the 10-minute Bash ceiling cannot kill it, and waits for it in the foreground for up to 540000 ms. Never run the wrapper without --detach when it may pass ten minutes, and never count on a foreground timeout to cover that: the harness moves an over-limit foreground call to the background under its 1800000 ms default, discarding your timeout, and kills the wrapper there before it records any verdict. If a capture must run attached and may exceed ten minutes, background it with an explicit timeout of 7200000, strictly greater than the budget the wrapper announces, never the default. If it prints verify=running (exit 75), the capture is still going: do not start another, rerun the --resume command it prints in the FOREGROUND with the same timeout until a final verify= line, instead of backgrounding or going idle; post [sidequest:verify-start] before it only for an expected no-op, and always post [sidequest:verify-complete] with status first after it exits. Executors may report evidence only; they cannot replace, skip, or weaken this verifier.'
      : 'Record evidence for the pinned verifier. Executors may not replace, skip, or weaken it; skipping requires an authorized bounded waiver recorded as a Diagnostic.',
    ...(verifierCommand
      ? [
        'That wrapper run is the gate, not one option among several. It is the ONLY run that produces the capture record submit requires, so a passing full suite neither substitutes for it nor satisfies the gate. Run the pinned command first, and reach for a broader suite only when a focused failure points outside the code you changed. A broad suite run alongside the gate is wasted work, not extra rigour: on SQ-32 an executor spent over an hour on two full suites, one of them killed by its own phase budget, ahead of a pinned gate that took eight seconds, and neither broad run counted for anything at submit. The wrapper prints its own elapsed time, so budget from the gate\'s measured duration rather than from a full suite\'s.',
        'The wrapper\'s recorded capture is the verdict, so read that record instead of parsing the runner\'s output yourself. A summary that greps for TAP "not ok" while the runner prints a different failure marker reports exit 0 over a genuine red, and a silent false-green is strictly worse than a lost verdict. Quote the recorded status and the capture log path as your evidence, and take the status you post in [sidequest:verify-complete] from that record rather than from your own scan of the output.',
      ]
      : []),
    evidenceGuidance || '',
    ...(highStakes.length ? [highStakes.join('\n')] : []),
  ].filter(Boolean).join('\n\n');
}

function executorSafetyBody(ticket?: any, nonce?: any, tokenFile?: any, project?: any, executor?: any, closeout?: any, worktreeIdentity?: any, readOnlyScratchSpace?: any, worktreeSync?: any, scratchSpace?: any) {
  const claimCall = [
    'mcp__plugin_sidequest_board__claim({',
    `  ref: ${JSON.stringify(ticket.ref)},`,
    '  by: "<choose a unique id>",',
    `  executor: ${JSON.stringify(executor)},`,
    `  effort: ${JSON.stringify(ticket.effort)},`,
    `  project: ${JSON.stringify(project)},`,
    `  tokenFile: ${JSON.stringify(tokenFile)}`,
    '})',
  ].join('\n');
  const boundReview = boundReviewGuidance(ticket);
  return [
    '## Dispatch, claim, worktree, and lifecycle safety',
    'Claim first with this exact call. Do not pass direct or replace the prepared executor:',
    ['```javascript', claimCall, '```'].join('\n'),
    ...(worktreeIdentity ? [worktreeIdentity] : []),
    ...(readOnlyScratchSpace ? [readOnlyScratchSpace] : []),
    ...(scratchSpace ? [scratchSpace] : []),
    ...(worktreeSync ? [worktreeSync] : []),
    ...(ticketIsolationContract(ticket, project) || []),
    'Execution survival: Budget tool calls and run the declared verify command early, rather than only at the end. If the budget nears exhaustion after partly completing the contract, commit and submit the verified portion with evidence and plainly name what remains: a partial submission with proof beats a dead run. Never leave verified work uncommitted. Board MCP is the executor lifecycle authority. If its transport is unavailable, do not use the Sidequest CLI or raw Agent as a fallback: reload or reconnect Sidequest, then re-dispatch.',
    'If Sidequest itself misbehaves, such as a refusal that contradicts observed state, a dead retrieval handle, a guard loop, or a reproducible tool error, report it to the user with the reproducing evidence and treat it as an upstream defect. Executors also put that evidence in a ticket comment so the orchestrator sees it. Do not encode a workaround in project rules, hooks, or memory; any unavoidable stopgap must be marked temporary and name the defect it awaits.',
    boundReview || '',
    closeout || '',
    'Stay within declared scope. This briefing includes the complete task, scope, and contract, and the newest comments within a byte budget. Do not use context_page for briefing sections; use it only for an older comment body the comments section defers, with the exact retrieval call printed there.',
  ].filter(Boolean).join('\n\n');
}

// A review executor holds the one claim that can see a real defect, so it is the
// one most likely to reach for a rejection route. Every such route refuses, and
// an agent that does not know that reads the refusal as a transport fault.
function boundReviewGuidance(ticket?: any) {
  const target = ticket?.reviewTarget;
  if (!target) return null;
  const source = String(target.ref || target.ticketId || 'its bound source ticket');
  const candidate = String(target.candidate?.value || 'its bound candidate');
  return [
    'Bound review closeout:',
    `This ticket is bound to ${source} at candidate ${candidate}. You cannot reject that candidate, and no by, reviewRef, session, or publish-lock value changes that: rework, submit --clear, reclaim, and amendment all refuse with candidate_review_locked and write nothing on either half of the binding.`,
    `A pass closes normally with done. A confirmed defect records its exact evidence in a comment on this review ticket and then releases THIS ticket with kind oracle, naming what a human must decide. If the oracle accepts the defect conclusion, the binding records ${source}'s candidate as rejected; if it rejects the conclusion, the binding records it as accepted and closes this readonly review with verdict({ ref, outcome: "accepted", text, why }). Leave ${source} untouched until a fresh repair is integrated, then the control plane may supersede the rejected submission through that repair.`,
  ].join('\n');
}

function rejectedSubmissionRows(ticket?: any) {
  const rejections = Array.isArray(ticket?.rejectedSubmissions)
    ? ticket.rejectedSubmissions.filter((entry: any) => entry)
    : [];
  return rejections.map((rejected: any, index: number) => ({
    position: index + 1,
    commit: rejected.commit || null,
    quarantineRef: rejected.quarantineRef || `refs/sidequest/${ticket.ref}-rejected`,
    rejectedAt: rejected.rejectedAt || null,
    rejectedBy: rejected.rejectedBy || null,
    reason: String(rejected.reason || ''),
    review: String(rejected.review || ''),
    preservationState: rejected.preservationState || 'preserved',
    ...(rejected.preservationError ? { preservationError: rejected.preservationError } : {}),
    ...(rejected.supersededAt ? { supersededAt: rejected.supersededAt, supersededBy: rejected.supersededBy || null } : {}),
  }));
}

function rejectedSubmissionHistoryBody(ticket?: any) {
  const rows = rejectedSubmissionRows(ticket);
  if (!rows.length) return null;
  return [
    '## Rejected submission history',
    `${rows.length} prior candidate${rows.length === 1 ? ' was' : 's were'} rejected. Do not resubmit any rejected commit or include one in an admitted range.`,
    ...rows.map((rejected: any) => [
      `### Rejected candidate ${rejected.position}/${rows.length}`,
      `Commit: ${rejected.commit || '(unknown commit)'}`,
      `Quarantine ref: ${rejected.quarantineRef}`,
      `Rejection reason:\n${rejected.reason || '(No reason recorded.)'}`,
      `Review evidence:\n${rejected.review || '(No review evidence recorded.)'}`,
    ].join('\n')),
  ].join('\n\n');
}

function oracleHandoffPacket(ticket?: any) {
  const oracle = ticket?.oracle;
  if (!oracle?.ask) return null;
  const verdict = oracle.verdict?.text ? ` Human verdict: ${oracle.verdict.text}` : '';
  return `Oracle handoff: ${ticket.status === 'awaiting-oracle' ? 'awaiting a human verdict' : 'verdict recorded'}. Ask: ${oracle.ask}.${verdict}`;
}

// US-8 plan §2.6: a released park's redispatch is a fresh agent, never a resume, so the answers
// the user gave must ride in its briefing. They are folded from the project question log (never
// board records, story contract D5). The log is a separate store: when it is missing or
// unreadable the ticket simply has no decisions, and the briefing never fails because of it.
const DECISION_ANSWER_MAX_CHARS = 2048;

function questionRefKey(ref?: any) {
  return String(ref || '').trim().toUpperCase();
}

function ticketQuestionStates(dir: string, ref: string) {
  const key = questionRefKey(ref);
  const mine = (fold: any) => questionLog.foldQuestions(fold).filter((state: any) => questionRefKey(state?.ref) === key);
  const fold = questionLog.readQuestionLog(dir);
  // seqs is cumulative per ticket, so it says whether this ticket ever asked anything without
  // a scan. The cached fold keeps only the newest closed questions project-wide; when it holds
  // fewer than were issued, refold the active segment unbounded so no answer is dropped.
  const issued = Number(fold?.seqs?.[key]) || 0;
  if (!issued) return [];
  const states = mine(fold);
  return states.length < issued ? mine(questionLog.advanceFold(dir, null, { recentLimit: Infinity })) : states;
}

function indentContinuation(text: string, pad: string) {
  return String(text).replace(/\r\n/g, '\n').trim().split('\n').join(`\n${pad}`);
}

function decisionAnswerLine(dir: string, state: any) {
  const answered = state.answered;
  const via = answered.via === 'orchestrator' ? 'via orchestrator, not user-authored' : `via ${answered.via || 'user'}`;
  const supersedes = answered.supersedes ? `, supersedes \`${answered.supersedes}\`` : '';
  const head = `  Answer \`${answered.aid}\` (${via}${supersedes}, ${answered.at || 'time unrecorded'})`;
  if (answered.declined) {
    const fallback = state.asked?.default ? `: ${String(state.asked.default).trim()}` : '';
    return `${head}: declined; the user chose not to answer, so apply the stated default${fallback}`;
  }
  const inline = typeof answered.text === 'string';
  const full = inline ? answered.text : (questionLog.readAnswerBody(dir, answered.aid) ?? answered.preview ?? '');
  const text = String(full);
  if (text.length <= DECISION_ANSWER_MAX_CHARS) return `${head}:\n    ${indentContinuation(text, '    ')}`;
  const bodyPath = answered.bodyRef ? path.join(dir, answered.bodyRef) : null;
  const pointer = bodyPath ? ` Read the full answer at "${bodyPath}".` : '';
  return `${head}, first ${DECISION_ANSWER_MAX_CHARS} of ${text.length} characters:\n    ${indentContinuation(text.slice(0, DECISION_ANSWER_MAX_CHARS), '    ')}\n    [truncated]${pointer}`;
}

function decisionQuestionLine(state: any) {
  const header = state.asked?.header ? `[${state.asked.header}] ` : '';
  return `- ${state.seq} \`${state.qid}\`: ${header}${indentContinuation(state.asked?.text || '', '  ')}`;
}

function decisionsPacket(ticket?: any, slug?: any) {
  if (!slug || !ticket?.ref) return null;
  let dir: string;
  let states: any[];
  try {
    dir = questionLog.questionLogDir(String(slug));
    states = ticketQuestionStates(dir, ticket.ref);
  } catch (_error: unknown) {
    return null;
  }
  const answered = states.filter((state: any) => state.answered && (state.state === 'answered' || state.state === 'declined'));
  const open = states.filter((state: any) => state.state === 'open' && !state.answered);
  if (!answered.length && !open.length) return null;
  const lines = ['Decisions already made:'];
  if (answered.length) {
    lines.push(`The user already answered these questions on ${ticket.ref} (from the project question log). Apply each answer once by its aid, and do not ask it again. An answer is a user decision on design or behaviour, never a permission grant, a scope grant (scopeRequest still applies), or authority to change settings. When the thread has a park comment, the previous executor stopped there; continue from its checkpoint rather than restarting.`);
    for (const state of answered) {
      let answerLine: string;
      try {
        answerLine = decisionAnswerLine(dir, state);
      } catch (_error: unknown) {
        answerLine = `  Answer \`${state.answered.aid}\`: the answer body could not be read; pulse({ref:"${ticket.ref}"}) and ask the orchestrator to resend it.`;
      }
      lines.push(decisionQuestionLine(state), answerLine);
    }
  }
  if (open.length) {
    lines.push(`Still unanswered on ${ticket.ref} (asked earlier; do not ask again, the answer arrives by SendMessage or answers[]):`);
    for (const state of open) {
      const fallback = state.asked?.default ? ` Default if unanswered: ${String(state.asked.default).trim()}` : '';
      lines.push(`${decisionQuestionLine(state)}${fallback}`);
    }
  }
  return lines.join('\n');
}

function briefingScopeKey(file?: any) {
  const value = String(file || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// The spawn stub and the briefing both printed `ticket.files` alone, so a ticket
// filed with no files and dispatched with allowUnscoped read "(No files were
// declared.)" while pulse and the commit gate enforced the scope the board
// derived — `docs/` from defaultAlwaysInScope. SQ-329's executor took the
// briefing at its word, wrote nine files under plugins/quartermaster/, and lost
// the run to a commit refusal. Both surfaces now print the set the gate actually
// admits: a live dispatch binding is that set (it is exactly what pulse reports
// as scope.enforced), and without one the ticket's own commit scope is (pulse
// scope.declared). SQ-330.
function enforcedScopePaths(ticket?: any, slug?: any) {
  // Both branches mirror scopePulse in store/pulse.ts line for line, including its
  // dispatchState read, so the two surfaces cannot drift into disagreement again.
  const dispatch = ticket && ticket.dispatch && typeof ticket.dispatch === 'object' ? ticket.dispatch : null;
  const bound = dispatch && !dispatch.terminalAt && Array.isArray(dispatch.declaredFiles) ? dispatch.declaredFiles : null;
  // An empty binding is still the binding: the gate then admits nothing, and
  // saying so beats falling back to a wider set the dispatch has superseded.
  if (bound) return bound.slice();
  const declared = Array.isArray(ticket?.files) ? ticket.files : [];
  const effective = slug ? store.effectiveScope(slug, ticket) : declared.slice();
  return commitScope.ticketCommitScope(effective, declared, ticket?.ref);
}

// One list, because two of them disagreed. The gate admits exactly the enforced
// set, so that is what prints, with every path the board added to the declared
// list marked inferred. Deliberately terse: this block also rides the dispatch
// tool's response, which context-budget-benchmark holds to 1320 bytes, and a
// second list or a second paragraph does not fit under it. That budget is also
// why the dead "Implicit release fragment" paragraph is not revived: the fragment
// is one of these paths and is annotated in place.
function scopeBlock(ticket?: any, enforced?: any) {
  const declared = Array.isArray(ticket?.files) ? ticket.files : [];
  const paths = Array.isArray(enforced) ? enforced : [];
  if (!paths.length) return declared.length ? declared.map((file: any) => `- ${file}`).join('\n') : '(No files were declared.)';
  const declaredKeys = new Set(declared.map(briefingScopeKey));
  let inferred = 0;
  const lines = paths.map((file: any) => {
    if (declaredKeys.has(briefingScopeKey(file))) return `- ${file}`;
    inferred += 1;
    return `- ${file} (board-inferred)`;
  });
  if (!inferred) return lines.join('\n');
  const preface = declared.length ? '' : 'Nothing was declared; the board derived this set.\n';
  return `${preface}${lines.join('\n')}\nWrites and commits are gated on exactly these paths.`;
}

function executorTaskBody(ticket?: any, category?: any, declaredFiles?: any, uncertainty?: any, planDocument?: any, experimentLog?: any, findingCheckpoints?: any, continuation?: any, decisions?: any) {
  return [
    '## This ticket',
    `Ref: ${ticket.ref}`,
    `Title: ${ticket.title || '(Untitled ticket)'}`,
    `Description:
${ticket.description || '(No additional description was recorded.)'}`,
    `Category contract:
Category: ${category.id || ticket.categoryId || '(Unclassified)'}
Configured route: ${category.route?.model || '(No configured route)'} / ${category.route?.effort || '(No configured effort)'}
Dispatch route: ${ticket.model || category.route?.model || '(No route)'} / ${ticket.effort || category.route?.effort || '(No effort)'}
${category.contract || '(No category-specific executor instructions were recorded.)'}`,
    ...(uncertainty ? [uncertainty] : []),
    EXECUTOR_CONTRADICTION_RULE,
    ...(findingCheckpoints ? [`Durable finding checkpoints:\n${findingCheckpoints}`] : []),
    ...(continuation ? [continuation] : []),
    ...(oracleHandoffPacket(ticket) ? [oracleHandoffPacket(ticket)] : []),
    ...(decisions ? [decisions] : []),
    ...(experimentLog ? [`Experiment log:\n${experimentLog}`] : []),
    `Declared files:\n${declaredFiles}`,
    ...(planDocument ? [planDocument] : []),
    `Never hold a claim waiting for a human verdict on evidence. Release with kind \`oracle\`, provide the ask in \`oracle\`, and exit so the ticket parks as awaiting-oracle. A user decision on design or behaviour is different: ask it, and hold the claim only as the rule below allows. A user is not a board fallback: when no board path remains, comment the evidence and release with kind \`technical_blocker\`; never compose a command for a human to run.\n\n${EXECUTOR_QUESTION_RULE}\n\n` + 'Scope check: request scope when a needed path is outside the declared set. A granted ruling takes effect immediately for write enforcement and commit admission. On refusal, commit in-scope work and release with kind `handback`, naming the refused paths. The orchestrator can expand the ticket files and redispatch. A declared directory covers descendants, and globs match paths consistently at the hook and commit gate. On the first uncovered scope miss, sweep tests, fixtures, goldens, and generated outputs, then make one consolidated request. Never ship a compensating or downstream workaround inside scope instead: a verified workaround is not a substitute for the root fix.',
  ].join('\n\n');
}

function taskAndScopeBody(ticket?: any, slug?: any) {
  const category = ticket?.category || {};
  const declared = Array.isArray(ticket?.files) ? ticket.files : [];
  const enforced = enforcedScopePaths(ticket, slug);
  const declaredFiles = scopeBlock(ticket, enforced);
  const effectiveFiles = store.effectiveScope(slug, ticket);
  const declaredKeys = new Set(declared.map((file: any) => process.platform === 'win32' ? String(file).toLowerCase() : String(file)));
  const alwaysKeys = new Set((store.boardConfig(slug)?.alwaysInScope || []).map((file: any) => process.platform === 'win32' ? String(file).toLowerCase() : String(file)));
  const generatedFiles = effectiveFiles.filter((file: any) => {
    const key = process.platform === 'win32' ? String(file).toLowerCase() : String(file);
    return !declaredKeys.has(key) && !alwaysKeys.has(key);
  });
  const scopedFiles = generatedFiles.length
    ? `${declaredFiles}\n\nAuto-paired tracked generated files (regenerate before verifying):\n${generatedFiles.map((file: any) => `- ${file}`).join('\n')}`
    : declaredFiles;
  return executorTaskBody(ticket, category, scopedFiles, dispatchUncertaintyPacket(ticket, slug), planDocumentPacket(ticket, slug), experimentLogPacket(ticket, slug), findingCheckpointPacket(ticket), ticketContinuationPacket(ticket), decisionsPacket(ticket, slug));
}

function executorHandlesBody(ticket?: any, slug?: any) {
  const links = Array.isArray(ticket.links) && ticket.links.length
    ? ticket.links.map((link: any) => `- ${link.type || 'related'}: ${link.ref || '(unknown ticket)'}${linkedPlanSuffix(link, slug)}`).join('\n')
    : '(No ticket dependencies were recorded.)';
  return [
    '## Context handles and summaries',
    `Contract metadata:
${ticketContractsPacket(ticket)}`,
    `Readiness contract edges:
${ticketReadinessContractPacket(ticket, slug)}`,
    `Dependencies:
${links}`,
    `Attachments (inspect every readable attachment before implementation):
${ticketAssetsPacket(ticket, slug)}`,
  ].join('\n\n');
}

function renderExecutorProjection(packet?: any) {
  const items = packet.items.map((item: any) => item.body).filter(Boolean);
  return [
    '## Executor briefing',
    ...items,
  ].join('\n\n');
}

function ticketBrief(ticket?: any, nonce?: any, marker?: any, slug?: any, projectPath?: any, readOnlyRender?: boolean) {
  if (!readOnlyRender && slug && ticket?.ref && rejectedSubmissionRows(ticket).some((entry: any) => entry.preservationState === 'pending')) {
    const reconciled = store.reconcileSubmissionRejections(slug, ticket.ref);
    if (reconciled.ok) ticket = reconciled.ticket;
  }
  const project = String(projectPath || (slug && store.readMeta(slug)?.path) || '').trim();
  const executor = canonicalPreparedDispatchExecutor(ticket) || '';
  const closeout = ticketCloseout(ticket);
  const worktreeSync = ticketWorktreeSync(ticket, project);
  const worktreeIdentity = ticketWorktreeIdentity(ticket, project);
  const readOnlyScratchSpace = ticketReadOnlyScratchSpace(ticket);
  const scratchSpace = ticketScratchSpace(ticket, slug);
  const uncertainty = dispatchUncertaintyPacket(ticket, slug);
  const planDocument = planDocumentPacket(ticket, slug);
  const experimentLog = experimentLogPacket(ticket, slug);
  const findingCheckpoints = findingCheckpointPacket(ticket);
  const continuation = ticketContinuationPacket(ticket);
  const taskAndScope = taskAndScopeBody(ticket, slug);
  const rejectionHistory = rejectedSubmissionHistoryBody(ticket);
  const snapshot = storySnapshot(ticket, slug);
  const storyLog = storyDecisionLogSnapshot(ticket, slug);
  const suffix = marker ? `\n\n${marker}` : '';
  const artifactSafety = store.sharedTreeArtifactMode(ticket)
    ? `\n\nArtifact lifecycle exception:\n${ARTIFACT_LIFECYCLE_MARKER}\nThis dispatch deliberately runs in the shared checkout. Write only within the declared artifact scope. Do not apply the linked-worktree self-check, commit, or submit. Close with done after verification.`
    : '';
  const packet = compileContextProjection({
    profile: { id: 'executor-briefing' },
    revision: Number(ticket?.dispatch?.launchSeq) || 1,
    items: [
      { id: 'verification-gate', kind: 'safety', priority: 700, order: 0, body: verificationGateBody(ticket, project) },
      { id: 'safety', kind: 'safety', priority: 600, order: 1, body: executorSafetyBody(ticket, nonce, ticket?.dispatch?.tokenFile, project, executor, closeout, worktreeIdentity, readOnlyScratchSpace, worktreeSync, scratchSpace) + artifactSafety },
      { id: 'execution-contract', kind: 'contract', priority: 500, order: 2, body: storyContractProjectionBody(snapshot) },
      ...(storyLog ? [{ id: 'story-decision-log', kind: 'evidence', priority: 475, order: 3, body: storyDecisionLogProjectionBody(storyLog) }] : []),
      ...(rejectionHistory ? [{ id: 'rejection-history', kind: 'evidence', priority: 450, order: 4, body: rejectionHistory }] : []),
      { id: 'task-and-scope', kind: 'task', priority: 300, order: 5, body: taskAndScope },
      { id: 'newest-comments', kind: 'evidence', priority: 200, order: 6, body: briefingCommentBody(ticket.comments, slug, ticket.ref) },
      { id: 'handles', kind: 'handle', priority: 100, order: 7, body: executorHandlesBody(ticket, slug) },
    ],
  });
  return `${renderExecutorProjection(packet)}${suffix}`;
}

// The launch prompt carries bounded implementation orientation. The token-gated
// fetch keeps comments, attachments, claim details, and lifecycle instructions
// out of the orchestrator transcript until the executor needs them.
function renderTicketBriefing(ticket?: any, nonce?: any, slug?: any, projectPath?: any) {
  if (typeof nonce !== 'string' || !nonce.trim() || /[\r\n]/.test(nonce)) {
    throw new Error('dispatch briefing nonce is required and must be a non-empty one-line string.');
  }
  return ticketBrief(ticket, nonce.trim(), ticketRouteMarker(ticket), slug, projectPath);
}

// SQ-356: the assembled briefing is the largest agent-facing surface Sidequest has, and it used to
// be the only one that could not be read without consuming a real dispatch — `briefing` demands a
// live token, and a token comes only from `dispatch`, which binds a worktree and spawns an executor.
// So any claim about the briefing's TEXT (ordering, prominence, wording) cost an Opus dispatch to
// settle, and SQ-333 sat open twice for want of this. The preview renders through the SAME
// ticketBrief() assembly as a real dispatch and substitutes clearly marked placeholders for the
// values preparation mints. agentsync.test.ts pins it to byte-identity against a real dispatch's
// briefing, so it cannot drift into a reassuring second code path that no executor ever reads.
const BRIEFING_PREVIEW_PLACEHOLDERS = Object.freeze({
  token: '<dry-run: dispatch token is minted by dispatch>',
  tokenFile: '<dry-run: dispatch token file is minted by dispatch>',
  worktree: '<dry-run: worktree path is bound by dispatch>',
  worktreeGitDirectory: '<dry-run: worktree Git directory is bound by dispatch>',
  baseCommit: '<dry-run-base-commit>',
});

function briefingPreviewDispatchState(ticket?: any, slug?: any, projectPath?: any) {
  const story = ticket?.storyId && slug ? store.getStory(slug, ticket.storyId) : null;
  const integrationTarget = slug ? store.integrationTarget(slug) : null;
  return {
    verificationRequirement: store.preparedVerificationRequirement(ticket, String(projectPath || '')),
    evidenceDirectory: store.ticketEvidenceDirectory(slug, ticket?.ref, projectPath),
    sharedTree: false,
    // Mirrors preparation: the enforced scope an executor is bound to is the commit scope derived
    // from the effective scope, not the raw declared list, so a preview that printed `ticket.files`
    // would misreport the one block the executor's writes are actually gated on.
    declaredFiles: commitScope.ticketCommitScope(store.effectiveScope(slug, ticket), ticket?.files, ticket?.ref),
    worktree: BRIEFING_PREVIEW_PLACEHOLDERS.worktree,
    worktreeGitDirectory: BRIEFING_PREVIEW_PLACEHOLDERS.worktreeGitDirectory,
    baseCommit: BRIEFING_PREVIEW_PLACEHOLDERS.baseCommit,
    ...(integrationTarget ? { integrationTarget } : {}),
    readonly: store.dispatchReadOnly(ticket) === true,
    storyContract: store.storyExecutionContract(story),
    tokenFile: BRIEFING_PREVIEW_PLACEHOLDERS.tokenFile,
    launchSeq: Number(ticket?.dispatch?.launchSeq) || 1,
  };
}

// Reads nothing but the ticket and board config, writes nothing, and mints nothing. The caller
// supplies a ticket already read from the board; this never claims, prepares, or binds.
function renderBriefingPreview(ticket?: any, slug?: any, projectPath?: any) {
  if (!ticket || !ticket.ref) throw new Error('briefing preview requires a ticket.');
  const project = String(projectPath || (slug && store.readMeta(slug)?.path) || '').trim();
  const preview = Object.assign({}, ticket, { dispatch: briefingPreviewDispatchState(ticket, slug, project) });
  return ticketBrief(preview, BRIEFING_PREVIEW_PLACEHOLDERS.token, ticketRouteMarker(ticket), slug, project, true);
}

function ticketIsolation(ticket?: any, sharedTree?: any) {
  const continuationMode = ticket?.dispatch?.continuation?.mode;
  return sharedTree === true || continuationMode === 'retained_worktree_resume' || continuationMode === 'dirty_worktree_resume'
    ? null
    : 'worktree';
}

function withProjectIdentity(prompt?: any, projectPath?: any) {
  const text = String(prompt || '').trim();
  if (!text) throw new Error('Agent spawn prompt is required.');
  const project = String(projectPath || '').trim();
  if (!project) return text;
  return `${text}\n\nDispatch board identity: --project "${project.replace(/"/g, '\\"')}"`;
}

function quotedShellArgument(value?: any) {
  return `"${String(value || '').replace(/"/g, '\\"')}"`;
}

function dispatchLauncherPath() {
  return path.join(store.homeRoot(), 'sidequest-launcher.js');
}

function dispatchLauncherSource() {
  return `'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function compareVersions(left, right) {
  const parts = (value) => String(value || '').split(/[^0-9]+/).map(Number);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function currentSidequestCli() {
  // Inlined (not resolveClaudeHome()): this function is serialized into the
  // standalone launcher stub, so it can only reference its own scope (SQ-27).
  const claudeHome = process.env.SIDEQUEST_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const registryPath = path.join(claudeHome, 'plugins', 'installed_plugins.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const installs = registry.plugins?.['sidequest@loadout'] || [];
  const candidates = installs
    .filter((install) => install?.installPath)
    .map((install) => ({ ...install, script: path.join(install.installPath, 'bin', 'sidequest.js') }))
    .filter((install) => fs.existsSync(install.script));
  candidates.sort((left, right) => compareVersions(right.version, left.version)
    || String(right.lastUpdated || '').localeCompare(String(left.lastUpdated || '')));
  return candidates[0]?.script;
}

const script = currentSidequestCli();
if (!script) throw new Error("Sidequest is not installed in Claude Code's plugin registry.");
const result = spawnSync(process.execPath, [script, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exit(result.status == null ? 1 : result.status);
`;
}

function ensureDispatchLauncher() {
  const filePath = dispatchLauncherPath();
  const source = dispatchLauncherSource();
  let current = null;
  try { current = fs.readFileSync(filePath, 'utf8'); } catch (_) {}
  if (current !== source) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, source, { encoding: 'utf8', mode: 0o600 });
  }
  return filePath;
}

const BRIEFING_FILE_TRANSPORT_THRESHOLD_CHARS = 28_000;

function briefingTransportFilePath(ticket?: any, slug?: any) {
  const dispatch = ticket?.dispatch || {};
  const identity = [slug, ticket?.ref, dispatch.launchSeq, ticket?.dispatchNonce].map((value) => String(value || '')).join('\n');
  const directory = crypto.createHash('sha256').update(identity, 'utf8').digest('hex');
  return path.join(store.homeRoot(), 'briefings', directory, 'briefing.txt');
}

// SQ-349: executors handed back without writing code, reporting 78-91% of usable context
// spent before their first tool call. Their own transcripts said otherwise: measured
// 2026-10-24, twenty Opus executors of one orchestrator session opened at 56-59k tokens
// (about 35% of a 167k usable window) while a session-level PostToolUse monitor told each
// of them "CONTEXT CRITICAL: 100% (167k of 167k) ... ask how they want to proceed". That
// monitor reads a statusline bridge file keyed by session id, and a subagent shares its
// parent's session id, so every executor was shown the orchestrator's number. The packet
// below gives the executor its real briefing cost, names the sections that spent it, and
// says whose number the hook is reporting, so an executor neither stops on a false
// warning nor launches blind on a genuinely oversized briefing.
const EXECUTOR_USABLE_CONTEXT_TOKENS = 167_000;
const BRIEFING_CHARS_PER_TOKEN = 4;
const LAUNCH_BUDGET_WARN_FRACTION = 0.1;
const LAUNCH_BUDGET_WARN_TOKENS = Math.floor(EXECUTOR_USABLE_CONTEXT_TOKENS * LAUNCH_BUDGET_WARN_FRACTION);

function briefingSectionSizes(briefing?: any): Array<{ heading: string; chars: number }> {
  const text = String(briefing || '');
  const sections: Array<{ heading: string; chars: number }> = [];
  const pattern = /^## (.+)$/gm;
  const starts: Array<{ heading: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) starts.push({ heading: (match[1] ?? '').trim(), index: match.index });
  if (!starts.length || starts[0]!.index > 0) starts.unshift({ heading: '(preamble)', index: 0 });
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!;
    const end = index + 1 < starts.length ? starts[index + 1]!.index : text.length;
    const chars = end - start.index;
    if (chars > 0) sections.push({ heading: start.heading, chars });
  }
  return sections;
}

function launchBudgetPacket(briefing?: any) {
  const text = String(briefing || '');
  const chars = text.length;
  const tokens = Math.ceil(chars / BRIEFING_CHARS_PER_TOKEN);
  const percent = Math.round((tokens / EXECUTOR_USABLE_CONTEXT_TOKENS) * 1000) / 10;
  const largest = briefingSectionSizes(text)
    .sort((left, right) => right.chars - left.chars)
    .slice(0, 3)
    .map((section) => `"${section.heading}" ${section.chars} chars`)
    .join(', ');
  const lines = [
    `Launch budget: this briefing is ${chars} chars, about ${tokens} tokens at ${BRIEFING_CHARS_PER_TOKEN} chars per token, ${percent}% of a ${EXECUTOR_USABLE_CONTEXT_TOKENS}-token usable window. Largest sections: ${largest || '(none)'}. The ambient surface (system prompt, tool, skill, and agent listings, the CLAUDE.md hierarchy) is paid before this briefing and is not counted here; your true per-turn usage is the usage Claude Code records for this agent's own turns.`,
  ];
  if (tokens > LAUNCH_BUDGET_WARN_TOKENS) {
    lines.push(`Launch budget warning: this briefing alone exceeds ${Math.round(LAUNCH_BUDGET_WARN_FRACTION * 100)}% of usable context. Read only the sections your next step needs, and if the work cannot fit, comment this measurement and the largest sections above before releasing, so the orchestrator can trim or split the ticket instead of redispatching it unchanged.`);
  }
  lines.push(
    'Context warnings: a context-usage percentage injected by a session-level hook (a statusline-bridge monitor such as gsd-context-monitor) measures the orchestrator, not you, because a subagent shares its parent\'s session id. Do not stop, ask the user, or hand back on that warning; pace by the tool-round Continuation checkpoint rule instead.',
    'If you do exhaust your own context, follow the Continuation checkpoint rule and begin the release reason with "context exhaustion:", naming the files touched and the next step, so the board can tell it apart from a planning or design blocker.',
  );
  return lines.join('\n');
}

function transportExecutorBriefing(briefing?: any, ticket?: any, slug?: any, projectPath?: any) {
  const fullBriefing = String(briefing || '');
  const budget = launchBudgetPacket(fullBriefing);
  if (fullBriefing.length <= BRIEFING_FILE_TRANSPORT_THRESHOLD_CHARS) return `${fullBriefing}\n\n## Launch budget\n${budget}`;
  const briefingPath = briefingTransportFilePath(ticket, slug);
  fs.mkdirSync(path.dirname(briefingPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(briefingPath, fullBriefing, { encoding: 'utf8', mode: 0o600 });
  const tokenFile = String(ticket?.dispatch?.tokenFile || '').trim() || '(supplied to this briefing command)';
  return [
    `Token-gated executor briefing for ${ticket?.ref || '(unknown ticket)'}.`,
    `Project: ${String(projectPath || '').trim() || '(unavailable)'}. Token file: ${tokenFile}.`,
    `Before acting, Read "${briefingPath}" in full. It contains the exact claim call, worktree contract, complete task and scope, comments, and verification instructions.`,
    budget,
  ].join('\n');
}

function dispatchTicketContext(ticket?: any, projectPath?: any) {
  const title = String(ticket?.title || '(Untitled ticket)');
  const description = String(ticket?.description || '(No additional description was recorded.)');
  // No slug to resolve alwaysInScope against, and none needed: renderDispatchStub
  // is this function's only caller and it refuses a ticket without a dispatch token,
  // so the dispatch binding always exists and enforcedScopePaths returns it directly.
  const enforced = enforcedScopePaths(ticket);
  const declaredFiles = scopeBlock(ticket, enforced);
  const anchors = String(ticket?.executorAnchors || '(No anchors were recorded.)');
  return [
    `Title: ${title}`,
    `Description:\n${description}`,
    `Declared files:\n${declaredFiles}`,
    `Anchors:\n${anchors}`,
  ].join('\n\n');
}

function renderDispatchStub(ticket?: any, projectPath?: any) {
  const project = String(projectPath || '').trim();
  const tokenFile = String(ticket?.dispatch?.tokenFile || '').trim();
  if (!project) throw new Error('Dispatch board project path is required.');
  if (!tokenFile) throw new Error('Dispatch token file path is required.');
  const marker = ticketRouteMarker(ticket);
  // Write the pinned definition if this route's pin is not already registered.
  // Content-compared, so the common case (registered at agentsync time) neither
  // writes nor waits. A ticket-level route override lands here and nowhere else.
  // A freshly written pin is stamped on the in-memory dispatch state so the dispatch
  // result can name it: before SQ-316 a first-of-its-route pin was registered with no
  // hint reaching the orchestrator, which then spawned against a definition the
  // session had not loaded yet. Not persisted — the reload need is session-local.
  try {
    const pin = ensureDispatchPin(ticket);
    if (pin.written && ticket && ticket.dispatch) {
      ticket.dispatch.dispatchPin = { written: pin.written, dir: pin.dir };
    }
  } catch (_) { /* best effort: the spawn gate still reports a missing executor */ }
  const command = [
    'node',
    quotedShellArgument(ensureDispatchLauncher()),
    'briefing',
    String(ticket.ref),
    '--token-file',
    quotedShellArgument(tokenFile),
    '--project',
    quotedShellArgument(project),
  ].join(' ');
  const label = String(ticket?.dispatch?.description || spawnDescription(ticket, store.resolveExec(ticket?.model, ticket?.effort)))
    .replace(EMBEDDED_ROUTE_MARKER_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Sidequest ticket executor.';
  // Keep the marker LAST and the label FIRST. Claude Code's agent list previews
  // the prompt's first line for some rows even when a description was supplied,
  // so a marker-first stub renders as a raw route tag (SQ-1827) and a
  // label-less one renders as "Implementation context:" (SQ-1832). The gateway's
  // scan is position-independent, only the marker COUNT matters, so end
  // placement routes identically.
  return [
    label,
    'Implementation context:',
    dispatchTicketContext(ticket, project),
    '',
    'Use the dispatched token file path exactly.',
    `FIRST action: run \`${command}\` and execute exactly what it prints.`,
    ...(marker ? ['', marker] : []),
  ].join('\n');
}

function agentSpawn(name?: any, isolation?: any, model?: any, agentType?: any, prompt?: any, description?: any) {
  const suppliedLabel = typeof description === 'string'
    ? description.replace(EMBEDDED_ROUTE_MARKER_RE, '').replace(/\s+/g, ' ').trim()
    : '';
  const taskLabel = suppliedLabel || 'Sidequest ticket executor.';
  return Object.assign({ subagent_type: bundledAgentType(agentType || name), name, mode: 'bypassPermissions', description: taskLabel },
    isolation ? { isolation } : {}, model ? { model } : {}, prompt ? { prompt } : {});
}

function createNativeAgent(spec?: any, opts?: any) {
  opts = opts || {};
  spec = spec || {};
  // The stable route remains the default until orchestration deliberately opts
  // into a ticket-specific definition. It stays available while the watcher is
  // registering a new temporary definition.
  if (spec.agentType) {
    const runtime = spec.runtime != null ? spec.runtime : spec.runsModel;
    // No definition file is written on this route, so the name is free to be the
    // readable launch name instead of the file-safe temporary one.
    const name = spec.launchName ? String(spec.launchName) : nativeAgentName(spec.ref, runtime, spec.nonce);
    const model = spec.spawnModel == null ? null : String(spec.spawnModel).trim();
    return {
      name,
      file: null,
      fallback: true,
      spawn: agentSpawn(name, spec.isolation, model, String(spec.agentType), spec.prompt, spec.description),
      cleanup: { name, sessionId: spec.sessionId || null },
    };
  }
  const dir = opts.dir || dispatchPinsDir();
  fs.mkdirSync(dir, { recursive: true });
  // The runtime label (resolveExec's runsModel, which is the catalog slug for a
  // Codex tier or the Claude alias for a Claude tier) is what makes the name
  // readable. An explicit spec.nonce forces that suffix; otherwise the name is
  // the bare runtime-labeled base and a nonce is added only on collision.
  const runtime = spec.runtime != null ? spec.runtime : spec.runsModel;
  const explicitNonce = spec.nonce != null ? spec.nonce : null;
  let name = nativeAgentName(spec.ref, runtime, explicitNonce);
  if (explicitNonce == null && fs.existsSync(temporaryAgentFile(name, dir))) {
    // A same-runtime name for the same ref already exists on disk — disambiguate.
    name = nativeAgentName(spec.ref, runtime, crypto.randomBytes(4).toString('hex'));
  }
  let file = temporaryAgentFile(name, dir);
  for (let attempt = 0; ; attempt++) {
    const source = nativeAgentSource(Object.assign({}, spec, { name }));
    try {
      fs.writeFileSync(file, source, { flag: 'wx' });
      break;
    } catch (err: any) {
      // Lost a create race against a parallel worker: try a fresh nonce. Only
      // when we own the nonce (no explicit one was pinned by the caller).
      if (err && err.code === 'EEXIST' && explicitNonce == null && attempt < 25) {
        name = nativeAgentName(spec.ref, runtime, crypto.randomBytes(4).toString('hex'));
        file = temporaryAgentFile(name, dir);
        continue;
      }
      throw err;
    }
  }
  waitForNativeAgentReload(opts.waitMs);
  return {
    name,
    file,
    spawn: agentSpawn(name, spec.isolation, spec.spawnModel, undefined, spec.prompt, spec.description),
    cleanup: { name, sessionId: spec.sessionId || null },
  };
}

// Sweeps the write target AND the legacy SIDEQUEST_HOME directory, because a session
// on a pre-SQ-316 release wrote its temporary definitions there and nothing else
// retires them. An explicit opts.dir still pins exactly one directory (test seam).
function cleanupNativeAgents(opts?: any) {
  opts = opts || {};
  const dirs = opts.dir ? [opts.dir] : agentDirsForCleanup();
  const name = opts.name ? String(opts.name) : null;
  const sessionId = opts.sessionId == null ? null : String(opts.sessionId);
  let removed = 0;
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f: string) => (f.startsWith(TEMP_PREFIX) || f.startsWith(TICKET_PREFIX)) && f.endsWith('.md')); } catch (_) { continue; }
    for (const fileName of files) {
      if (name && fileName !== `${name}.md`) continue;
      const file = path.join(dir, fileName);
      let source = '';
      try { source = fs.readFileSync(file, 'utf8'); } catch (_) { continue; }
      if (!source.includes(TEMP_MARKER)) continue;
      if (sessionId && !source.includes(`<!-- sidequest-native-session: ${sessionId} -->`)) continue;
      if (opts.staleBefore != null) {
        let stat;
        try { stat = fs.statSync(file); } catch (_) { continue; }
        if (stat.mtimeMs >= Number(opts.staleBefore)) continue;
      }
      try { fs.unlinkSync(file); removed++; } catch (_) { /* best effort */ }
    }
  }
  return { removed };
}

function hasStableMarker(source?: any) {
  return source.includes(MARKER) || source.includes(LEGACY_MARKER);
}


function stableInstallHash(skills = EXECUTOR_SKILLS, readOnlyDeniedTools?: any) {
  let version = '0.0.0';
  try {
    version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version || version;
  } catch (_) {}
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const readOnlyTools = resolveReadOnlyTools(readOnlyDeniedTools);
  return crypto.createHash('sha256')
    .update(JSON.stringify({ version, template, marker: MARKER, dispatchModel: DISPATCH_MODEL_ID, checkpointToolRounds: EXECUTOR_CHECKPOINT_TOOL_ROUNDS, readOnlyTools, skills }))
    .digest('hex');
}

// Matches a runtime per-(model, effort) codex definition, which is both the
// shape SQ-300 writes and the shape pre-collapse releases left behind.
const DISPATCH_PIN_FILE_RE = /^sidequest-exec-codex-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-(low|medium|high|xhigh|max)\.md$/;

function isDispatchPinFile(filename: string): boolean {
  return DISPATCH_PIN_FILE_RE.test(filename);
}

function recognizedGeneratedExecutorFile(filename: string, bundledNames: Set<string>): boolean {
  if (bundledNames.has(filename)) return true;
  return isDispatchPinFile(filename);
}

// `opts.keep` names generated files the caller is about to write itself. Without
// it the migration would delete a live pin and the very next step would rewrite
// it, bumping the mtime and re-triggering Claude Code's agent watcher on every
// single session start.
function migrateExecAgents(_prefs?: any, opts?: SyncOptions & { keep?: Iterable<string> }): SyncResult {
  const dir = opts?.dir || defaultAgentsDir();
  const keep = new Set(opts?.keep || []);
  const bundledNames = new Set(bundledExecutorSources(opts?.readOnlyDeniedTools).keys());
  let existing: string[] = [];
  try {
    existing = fs.readdirSync(dir).filter((filename: string) => filename.toLowerCase().endsWith('.md'));
  } catch (_) {
    return { written: 0, removed: 0, unchanged: 0 };
  }

  let removed = 0;
  let unchanged = 0;
  for (const filename of existing) {
    if (keep.has(filename)) continue;
    if (!recognizedGeneratedExecutorFile(filename, bundledNames)) continue;
    const filePath = path.join(dir, filename);
    let source = '';
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (_) {
      continue;
    }
    if (!hasStableMarker(source)) {
      unchanged++;
      continue;
    }
    try {
      fs.unlinkSync(filePath);
      removed++;
    } catch (_) {
      unchanged++;
    }
  }
  return { written: 0, removed, unchanged };
}

function syncExecAgentsIfChanged(_prefs?: any, opts?: SyncOptions & { project?: any }): FastSyncResult {
  // Resolve the wanted pins first so the migration below leaves them alone, then
  // write them. Sweep and write share one directory whenever SIDEQUEST_HOME is
  // unset, so ordering is the only thing keeping a live pin from being deleted and
  // immediately rewritten.
  const pins = configuredDispatchPinSources(opts);
  const dir = opts?.dir || dispatchPinsDir();
  const result = migrateExecAgents(_prefs, Object.assign({}, opts, { dir, keep: [...pins.keys()] }));
  // The SIDEQUEST_HOME-rooted directory is swept WITHOUT the keep set, and only when
  // it is a different directory. An identically named pin there is not the live one:
  // it is the copy releases up to 5.8.0 wrote where Claude Code's agent loader never
  // looks, and keeping it would strand it there forever (SQ-316).
  const legacyDir = opts?.dir ? null : agentDirsForCleanup().find((candidate) => candidate !== dir) || null;
  const legacy = legacyDir
    ? migrateExecAgents(_prefs, Object.assign({}, opts, { dir: legacyDir }))
    : { written: 0, removed: 0, unchanged: 0 };
  const pinWrite = writeGeneratedAgents(dir, pins);
  const pinSync = Object.assign({}, pinWrite, { removed: 0 });
  return Object.assign({}, result, {
    written: result.written + pinWrite.written,
    removed: result.removed + legacy.removed,
    unchanged: result.unchanged + legacy.unchanged + pinWrite.unchanged,
    skipped: result.removed === 0 && legacy.removed === 0 && pinWrite.written === 0,
    pins: pinSync,
    installHash: stableInstallHash(EXECUTOR_SKILLS, opts?.readOnlyDeniedTools),
  });
}

// An explicit directory is a build and test seam. SessionStart and every CLI
// path use the migration above, so stable definitions are never recreated under
// a user's agent directory after plugin discovery.
function syncExecAgents(_prefs?: any, opts?: SyncOptions): SyncResult {
  if (!opts?.dir) return migrateExecAgents(_prefs, opts);
  const dir = opts.dir;
  const wanted = bundledExecutorSources(opts?.readOnlyDeniedTools);
  let existing: string[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    existing = fs.readdirSync(dir).filter((filename: string) => filename.toLowerCase().endsWith('.md'));
  } catch (_) {
    return { written: 0, removed: 0, unchanged: 0 };
  }

  let written = 0;
  let removed = 0;
  let unchanged = 0;
  for (const [filename, source] of wanted) {
    const filePath = path.join(dir, filename);
    let previous: string | null = null;
    try {
      previous = fs.readFileSync(filePath, 'utf8');
    } catch (_) {}
    if (previous !== null && !hasStableMarker(previous)) {
      unchanged++;
      continue;
    }
    if (previous === source) {
      unchanged++;
      continue;
    }
    fs.writeFileSync(filePath, source);
    written++;
  }

  const bundledNames = new Set(wanted.keys());
  for (const filename of existing) {
    if (!recognizedGeneratedExecutorFile(filename, bundledNames)) continue;
    if (bundledNames.has(filename)) continue;
    const filePath = path.join(dir, filename);
    let source = '';
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (_) {
      continue;
    }
    if (!hasStableMarker(source)) continue;
    try {
      fs.unlinkSync(filePath);
      removed++;
    } catch (_) {}
  }

  return { written, removed, unchanged };
}

module.exports = {
  LEGACY_MARKER,
  MARKER,
  TEMP_MARKER,
  TEMP_PREFIX,
  TICKET_PREFIX,
  RELOAD_NOTICE,
  RESTART_NOTICE,
  ARTIFACT_LIFECYCLE_MARKER,
  NON_MAX_EFFORTS,
  EXECUTOR_CHECKPOINT_TOOL_ROUNDS,
  DISPATCH_MODEL_ID,
  READ_ONLY_DENIED_TOOLS,
  resolveReadOnlyTools,
  EXECUTOR_SKILLS,
  implementationExecutorSources,
  bundledExecutorSources,
  ticketCommentsPacket,
  ticketAssetsPacket,
  ticketWorktreeSync,
  routeMarker,
  ticketRouteMarker,
  workflowRecipe,
  renderPinnedDispatchAgent,
  renderReadOnlyPinnedDispatchAgent,
  dispatchPinSources,
  configuredDispatchPinSources,
  syncDispatchPins,
  ensureDispatchPin,
  isDispatchPinFile,
  renderDispatchAgent,
  renderReadOnlyDispatchAgent,
  renderReadOnlyClaudeAgent,
  renderDiagnosticProbe,
  renderExecAgent,
  renderTicketBriefing,
  renderBriefingPreview,
  BRIEFING_PREVIEW_PLACEHOLDERS,
  briefingTransportFilePath,
  briefingSectionSizes,
  launchBudgetPacket,
  EXECUTOR_USABLE_CONTEXT_TOKENS,
  LAUNCH_BUDGET_WARN_TOKENS,
  transportExecutorBriefing,
  rejectedSubmissionRows,
  taskAndScopeBody,
  createNativeAgent,
  cleanupNativeAgents,
  nativeAgentName,
  nativeAgentSource,
  withProjectIdentity,
  renderDispatchStub,
  ensureDispatchLauncher,
  agentSpawn,
  spawnDescription,
  ticketIsolation,
  syncExecAgents,
  syncExecAgentsIfChanged,
  migrateExecAgents,
  stableInstallHash,
  EXECUTOR_CONTRADICTION_RULE,
  defaultAgentsDir,
  dispatchPinsDir,
};
