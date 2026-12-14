#!/usr/bin/env node
'use strict';

/**
 * SessionEnd: tally this one session's friction (denials, interrupts, corrections, errors) into
 * the project's state file. Cheap by design: one streamed pass over the transcript that just
 * ended, no LLM, no network, nothing injected. The resupply skill and the SessionStart nudge read
 * these tallies later.
 *
 * The tally produces no session output, and Claude Code cancels SessionEnd hooks that are still
 * running when the session exits, so the hook itself only validates the payload, starts a detached
 * child, and returns (US-10 detach rule). The child streams the transcript, then takes a per-project
 * lock around the state file's read-modify-write, so two sessions ending together both land their
 * tally instead of the later rename discarding the earlier one.
 */

const fs = require('node:fs');

const { acquireLock, detachNode } = require('./lib/detach.js');
const { projectStateFile, recordSessionTally } = require('../lib/state.js');
const { tallyTranscript } = require('../lib/mine.js');

const DETACHED_FLAG = '--detached';
// The lock covers one state-file read and atomic write; a holder older than this has died.
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 20_000;

function readStdin() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/** The tally job a SessionEnd payload asks for, or null when there is nothing to tally. */
function tallyJob(data = {}, environment = process.env) {
  const transcriptPath = data.transcript_path;
  const sessionId = data.session_id;
  const projectDir = environment.CLAUDE_PROJECT_DIR || data.cwd;
  if (!transcriptPath || !sessionId || !projectDir) return null;
  if (!fs.existsSync(transcriptPath)) return null;
  return { transcriptPath, sessionId, projectDir };
}

function stateLockFile(projectDir, environment = process.env) {
  return `${projectStateFile(projectDir, environment)}.lock`;
}

/**
 * The detached child's work: stream the transcript outside the lock, then record under it. Idempotent:
 * recordSessionTally replaces any earlier tally for the same session id.
 */
async function runTally(job, environment = process.env, options = {}) {
  const tally = await tallyTranscript(job.transcriptPath, job.sessionId);
  const release = acquireLock(stateLockFile(job.projectDir, environment), {
    staleMs: options.staleMs ?? LOCK_STALE_MS,
    waitMs: options.waitMs ?? LOCK_WAIT_MS,
  });
  if (!release) return false;
  try {
    recordSessionTally(job.projectDir, job.sessionId, tally, environment);
    return true;
  } finally {
    release();
  }
}

async function main(argv = process.argv.slice(2)) {
  if (argv[0] === DETACHED_FLAG) {
    await runTally(JSON.parse(argv[1]));
    return;
  }
  const job = tallyJob(readStdin());
  if (job) detachNode(__filename, [DETACHED_FLAG, JSON.stringify(job)]);
}

if (require.main === module) main().catch(() => {}).finally(() => process.exit(0));

module.exports = { DETACHED_FLAG, LOCK_STALE_MS, runTally, stateLockFile, tallyJob };
