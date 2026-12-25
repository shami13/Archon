/**
 * The caller's review stamp (archon-loop input `stamp`), on every route.
 *
 * Runs the caller's trusted command, with the pull request URL as its last argument, in a
 * detached worktree of the head this lap checks, so the run's own checkout (which the app
 * check merges with the default branch) never moves. The command reviews that exact head and
 * writes its approval into the pull request body only when it approves: exit 0 approved,
 * 1 blocking findings (printed), anything else unavailable. A head that moved while it ran is
 * not approved. It never fails the run: the reviewer and the merge gate read `status`.
 *
 * Bound inputs (`with:` bindings, canonical text in env):
 * - INPUTS_STAMP_COMMAND: the caller's `stamp` input.
 * - INPUTS_PR: the pull request URL (`$subject.output.pr`); empty when nothing was delivered.
 * - INPUTS_HEAD: the head the app check tests (`$subject.output.head`).
 *
 * Output: `{ "status": "approved" | "findings" | "unavailable", "pr", "head", "output" }`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emit, trimmed } from '../../.shared/io.ts';

export type StampStatus = 'approved' | 'findings' | 'unavailable';

/** Under the node's timeout, so a hung review still reports instead of being killed. */
const COMMAND_TIMEOUT_MS = 1_500_000;
const OUTPUT_LIMIT = 20_000;

function run(cmd: string[], cwd?: string, timeout?: number): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', timeout });
  return { code: result.exitCode ?? -1, out: result.stdout.toString(), err: result.stderr.toString() };
}

/** What the command's exit says about `head`, given the pull request's head once it finished. */
export function stampStatus(code: number, head: string, headAfter: string): StampStatus {
  if (headAfter !== head) return 'unavailable';
  return code === 0 ? 'approved' : code === 1 ? 'findings' : 'unavailable';
}

interface Stamp {
  status: StampStatus;
  pr: string;
  head: string;
  output: string;
}

function stamp(command: string, pr: string, head: string): Stamp {
  const unavailable = (output: string): Stamp => ({ status: 'unavailable', pr, head, output });
  if (pr === '' || head === '') return unavailable('no pull request head to stamp');
  const fetched = run(['git', 'fetch', '--quiet', 'origin', head]);
  if (fetched.code !== 0) return unavailable(`git fetch of ${head} failed: ${fetched.err.trim()}`);
  const checkout = mkdtempSync(join(tmpdir(), 'archon-stamp-'));
  let result: { code: number; out: string; err: string };
  try {
    const added = run(['git', 'worktree', 'add', '--quiet', '--detach', checkout, head]);
    if (added.code !== 0) return unavailable(`git worktree add of ${head} failed: ${added.err.trim()}`);
    result = run(['bash', '-c', `${command} "$1"`, 'stamp', pr], checkout, COMMAND_TIMEOUT_MS);
  } finally {
    run(['git', 'worktree', 'remove', '--force', checkout]);
    rmSync(checkout, { recursive: true, force: true });
  }
  const view = run(['gh', 'pr', 'view', pr, '--json', 'headRefOid', '--jq', '.headRefOid']);
  const headAfter = view.code === 0 ? view.out.trim() : '';
  const status = stampStatus(result.code, head, headAfter);
  const moved = headAfter === head ? '' : `\nstamp: the pull request's head is ${headAfter || '(unreadable)'} now, not ${head}; this result covers no head.`;
  return { status, pr, head, output: `${result.out}${result.err}${moved}`.slice(-OUTPUT_LIMIT) };
}

if (import.meta.main) {
  emit(stamp(trimmed(process.env.INPUTS_STAMP_COMMAND), trimmed(process.env.INPUTS_PR), trimmed(process.env.INPUTS_HEAD)));
}
