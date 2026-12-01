#!/usr/bin/env node
import './shared/sqlite-budget.js';
import { readStdin, stringField, isRecord, type HookInput } from './shared/input.js';
import { runtimeModule } from './shared/paths.js';
import {
  bindObservedRuntimeIdentity,
  enclosingCheckout,
  executorAgent,
  isolationExpectation,
} from './shared/runtime-identity.js';

// SQ-2159. The declared-write guard repairs a dispatch whose SubagentStart beat
// its own worktree creation, but a read-only executor never writes, so a review
// run stayed identity-less and its terminal done could not satisfy the
// independent candidate-review gate. Every executor reaches the board to claim
// and again to close, so a board call is the lifecycle event a read-only run
// necessarily makes while the binding can still be repaired. Nothing here can
// deny or rewrite the call: it only re-offers the checkout the harness put this
// agent in, and the store decides whether that is the exact reserved target.
// SQ-441: claim arrives as `mcp__plugin_sidequest_board__claim` from the plugin's
// `board` server and as `mcp__sidequest__claim` from a server registered directly
// under its SERVER_NAME (src/lib/mcp.ts). hooks.json routes both namespaces here.
const CLAIM_TOOL = /^mcp__(?:plugin_sidequest_board|sidequest)__claim$/;

function bindClaimRuntimeIdentity(input: HookInput, agentId: string, executor: string): boolean {
  if (!CLAIM_TOOL.test(stringField(input, 'tool_name')) || !isRecord(input.tool_input)) return false;
  const toolInput = input.tool_input;
  const ref = String(toolInput.ref || '').trim();
  const cwd = stringField(input, 'cwd');
  const sessionId = stringField(input, 'session_id', 'sessionId');
  if (!agentId || !sessionId || !executorAgent(executor) || !ref || String(toolInput.executor || '').trim() !== executor) return true;
  try {
    const store = require(runtimeModule('store')) as {
      findProject: (project: string) => { ok?: boolean; slug?: string };
      sessionProjectRoot: () => string;
      bindClaimRuntimeIdentity: (slug: string, ref: string, options: unknown) => unknown;
    };
    // `project` is optional on claim. The MCP claim handler resolves an omitted
    // project through store.sessionProjectRoot, so the bind must use the same
    // authority (not the tool call's cwd, which is a worktree or an unrelated
    // checkout) or the legal no-project claim binds nothing and every later
    // shared-tree write is refused as an unknown identity.
    const project = String(toolInput.project || '').trim() || store.sessionProjectRoot();
    const found = store.findProject(project);
    if (found.ok && found.slug) {
      // SQ-324: the checkout the harness actually put this agent in. The claim is the only call that knows
      // it alongside a per-dispatch token, so it is the only evidence that can say which ticket owns which
      // isolated worktree. Creation attributes its leases in board order and a concurrent fan-out crosses
      // them; without this the store bound the crossed lease as authoritative and the executor found out
      // from a refused Edit. A non-linked checkout is reported separately rather than dropped: an isolated
      // dispatch whose executor is standing in the shared checkout is the other half of the same defect.
      const checkout = cwd ? enclosingCheckout(cwd) : null;
      store.bindClaimRuntimeIdentity(found.slug, ref, {
        token: toolInput.token,
        tokenFile: toolInput.tokenFile,
        executor,
        effort: toolInput.effort,
        agentId,
        sessionId,
        observedWorktree: checkout?.linked ? checkout.root : null,
        observedCheckout: checkout?.root || null,
      });
    }
  } catch (_) {
  }
  return true;
}

function main(): void {
  const input = readStdin();
  if (!input) return;
  const agentId = stringField(input, 'agent_id', 'agentId');
  const executor = stringField(input, 'agent_type', 'agentType', 'subagent_type');
  if (bindClaimRuntimeIdentity(input, agentId, executor)) return;
  if (!agentId || !executorAgent(executor)) return;

  const cwd = stringField(input, 'cwd');
  if (!cwd) return;
  const checkout = enclosingCheckout(cwd);
  if (!checkout?.linked) return;

  const found = isolationExpectation(input, agentId, executor, true, checkout.root);
  if (found?.terminal || found?.identityBound) return;
  bindObservedRuntimeIdentity(input, agentId, executor, checkout.root);
}

try {
  main();
} catch (_) {
  process.exit(0);
}
