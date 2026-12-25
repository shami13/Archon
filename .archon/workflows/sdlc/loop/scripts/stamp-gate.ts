/**
 * Holds the reviewer's `merge` or `approved` to the caller's review stamp (archon-loop input `stamp`).
 *
 * The reviewer is told to approve only the head the stamp approved; this step, with no model,
 * checks that it did, and that the pull request's head is still that one. When the stamp did not
 * approve the head the reviewer named, or the pull request moved past it, it posts
 * `Loop review: review unavailable` on the pull request, so the approval above it does not stand
 * and the next lap continues the pull request. The merge gate refuses that head on its own too.
 *
 * Bound inputs (`with:` bindings, canonical text in env):
 * - INPUTS_STAMP: the stamp node's output (empty when it was skipped).
 * - INPUTS_OUTCOME, INPUTS_SHA, INPUTS_PR: the reviewer's verdict.
 * - INPUTS_ROUTE: the lap's route, for the comment.
 *
 * Output: `{ "ok": boolean, "reason": string }`; the step fails only when its comment cannot be posted.
 */

import { emit, refuse, text, trimmed } from '../../.shared/io.ts';
import { stampRefusal } from '../../.shared/merge-gate.ts';

function run(cmd: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
  return { code: result.exitCode ?? -1, out: result.stdout.toString(), err: result.stderr.toString() };
}

function gate(): void {
  const outcome = trimmed(process.env.INPUTS_OUTCOME);
  const pr = trimmed(process.env.INPUTS_PR);
  if (outcome !== 'merge' && outcome !== 'approved') {
    emit({ ok: true, reason: `the reviewer returned ${outcome || 'nothing'}, which approves no head` });
    return;
  }
  // A reviewer may name the commit by a short id (seen live); compare the full one it stands for.
  const named = trimmed(process.env.INPUTS_SHA);
  const resolved = named === '' ? null : run(['git', 'rev-parse', '--verify', '--quiet', `${named}^{commit}`]);
  const sha = resolved !== null && resolved.code === 0 ? resolved.out.trim() : named;
  const view = pr === '' ? null : run(['gh', 'pr', 'view', pr, '--json', 'headRefOid', '--jq', '.headRefOid']);
  const current = view !== null && view.code === 0 ? view.out.trim() : '';
  const refusal =
    stampRefusal(text(process.env.INPUTS_STAMP), sha, pr, true) ??
    (current === sha ? null : `the pull request's head is ${current.slice(0, 12) || '(unreadable)'} now, not the approved ${sha.slice(0, 12)}`);
  if (refusal === null) {
    emit({ ok: true, reason: `the review stamp approved ${sha}` });
    return;
  }
  const body = `Loop review: review unavailable (route: ${trimmed(process.env.INPUTS_ROUTE)}). The reviewer returned \`${outcome}\`, but ${refusal}, so this head is not approved. The next lap continues this pull request.`;
  const posted = pr === '' ? { code: 1, err: 'no pull request to comment on' } : run(['gh', 'pr', 'comment', pr, '--body', body]);
  if (posted.code !== 0) {
    refuse(`stamp-gate: ${refusal}, and the comment saying so was not posted: ${posted.err.trim()}`);
    return;
  }
  emit({ ok: false, reason: refusal });
}

if (import.meta.main) gate();
