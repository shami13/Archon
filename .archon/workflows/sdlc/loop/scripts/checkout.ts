/**
 * Put the run's checkout on the branch of the pull request a `continue` move finishes.
 *
 * Another worktree may have that branch checked out: a run that failed or ended. Commits that
 * only this machine has are adopted when a kept claim (the note a run's release leaves as it ends)
 * names the branch at its current tip and the run store says that run is terminal now, which proves
 * it ended there and was not resumed; a claim expiring by age proves nothing, as a run may outlive it. Adopted, the
 * branch is checked out at its local tip, with origin's copy merged in when the two diverged,
 * so the builder carries that work on and the gate reviews it before anything is pushed
 * (shami13/Archon#22). Uncommitted changes in a holder, a merge that conflicts, or an origin
 * that cannot be listed still make the lap leave the item (`ok: "false"`, the reason names the
 * work) with nothing moved. Without local-only work each holder is detached at the commit it
 * had, and the branch is checked out here at origin's commit. The builder never forces a checkout.
 *
 * Bound inputs (`with:` bindings, canonical text in env):
 * - INPUTS_PR: the pull request URL the move continues.
 * - INPUTS_TARGET: the work item URL, whose comments (with the pull request's) hold kept claims.
 */
import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalRepoOfOrigin } from '../../.shared/builder-report.ts';
import { CLAIM_PREFIX, KEPT_NOTE, comments, workItem } from '../../.shared/claims.ts';
import { pullRefOf } from '../../.shared/external-review.ts';
import { forgeSource, sameRepo } from '../../.shared/forge.ts';
import { holders, unsavedParts, unsavedWork } from '../../.shared/held-branch.ts';
import { emit, refuse, trimmed } from '../../.shared/io.ts';
import { viewPr } from '../../.shared/pr.ts';

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString().trim();
}

/**
 * Whether a run's release left a kept claim naming `branch` with `commit` as its newest unpushed
 * commit: positive evidence that the run which made that work has ended, at exactly this tip.
 */
export type KeptReceipt = (branch: string, commit: string) => boolean;

/**
 * A kept-claim receipt read from the comments' bodies (the work item's and the pull request's). The
 * note alone is history: a failed run can be resumed at the same tip and leave it unchanged, so the
 * run it names must also be terminal now (`ended`, read from the run store).
 */
export function receiptIn(bodies: readonly string[], ended: (run: string) => boolean): KeptReceipt {
  return (branch, commit) =>
    bodies.some(
      body =>
        body.startsWith(CLAIM_PREFIX) &&
        body.includes(KEPT_NOTE) &&
        body.includes(`${branch} has `) &&
        body.includes(commit) &&
        ended(body.slice(CLAIM_PREFIX.length).split(/\s/, 1)[0] ?? '')
    );
}

/** The run store's terminal states (`consumer.py`'s ENDED); a resumed run is `running` again. */
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/**
 * Whether `run` has ended, by the Archon run store (`<ARCHON_HOME or ~/.archon>/archon.db`, read
 * only). An unknown run, or a store that cannot be read, proves nothing and counts as not ended.
 */
export function runEnded(run: string, home = process.env.ARCHON_HOME || join(homedir(), '.archon')): boolean {
  if (!/^[0-9a-f]{8,64}$/.test(run)) return false;
  try {
    const db = new Database(join(home, 'archon.db'), { readonly: true });
    try {
      const row = db.query('SELECT status FROM remote_agent_workflow_runs WHERE id = ?').get(run) as { status?: string } | null;
      return row !== null && TERMINAL.has(row.status ?? '');
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Check `branch` out in `cwd` at origin's commit, unless work that exists only here is in the way.
 * Unpushed commits are adopted only with `kept` evidence that their run ended at this tip; claims
 * expire by the clock, and a run past its claim's age may still be working.
 */
export function takeBranch(branch: string, cwd: string, kept: KeptReceipt = () => false): { ok: 'true' | 'false'; reason: string } {
  if (git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) === branch) return { ok: 'true', reason: `the checkout is already on ${branch}` };
  const held = holders(branch, cwd);
  // Read before the check: the branch moves below only while it is still this commit.
  const tip = tipOf(branch, cwd);
  const parts = unsavedParts(branch, held, cwd);
  const ended = parts.commits.length > 0 && kept(branch, parts.commits[0]);
  if (parts.listed && parts.dirty.length === 0 && ended) return adoptBranch(branch, tip, held, parts.commits, cwd);
  const unsaved = unsavedWork(branch, held, cwd);
  if (unsaved !== undefined) {
    const where = held.length > 0 ? ` (checked out in ${held.join(', ')})` : '';
    const proof = parts.commits.length > 0 && !ended ? '; no kept claim shows the run that made it ended at this tip' : '';
    return { ok: 'false', reason: `${branch}${where} holds work no remote has: ${unsaved}${proof}; this lap leaves the item` };
  }
  if (Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).exitCode !== 0) {
    throw new Error(`origin has no branch ${branch}; there is nothing to check out`);
  }
  return moveBranch(branch, tip, held, cwd);
}

function tipOf(branch: string, cwd: string): string {
  const result = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { stdout: 'pipe' });
  return result.exitCode === 0 ? result.stdout.toString().trim() : '';
}

/**
 * Take `branch` here at its local tip, keeping the commits an ended run left unpushed. The
 * holders are detached first; the branch is checked out only while it is still `tip`. When
 * origin's copy has commits the tip lacks, origin is merged in (never rebased, so nothing is
 * force-pushed later); a merge that conflicts is aborted and the lap leaves the item.
 */
export function adoptBranch(
  branch: string,
  tip: string,
  held: readonly string[],
  commits: readonly string[],
  cwd: string
): { ok: 'true' | 'false'; reason: string } {
  for (const worktree of held) git(worktree, ['checkout', '--quiet', '--detach']);
  const before = git(cwd, ['rev-parse', 'HEAD']);
  const back = Bun.spawnSync(['git', '-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { stdout: 'pipe' }).stdout.toString().trim() || before;
  const taken = Bun.spawnSync(['git', '-C', cwd, 'checkout', '--quiet', branch], { stderr: 'pipe' });
  if (taken.exitCode !== 0) {
    return { ok: 'false', reason: `${branch} could not be checked out here (${taken.stderr.toString().trim()}); this lap leaves the item` };
  }
  const now = git(cwd, ['rev-parse', 'HEAD']);
  if (now !== tip) {
    git(cwd, ['checkout', '--quiet', back]);
    return { ok: 'false', reason: `${branch} moved while this lap checked it (now ${now.slice(0, 7)}); this lap leaves the item` };
  }
  const remote = `refs/remotes/origin/${branch}`;
  const onOrigin = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--verify', '--quiet', remote]).exitCode === 0;
  let merged = '';
  if (onOrigin && Bun.spawnSync(['git', '-C', cwd, 'merge-base', '--is-ancestor', remote, 'HEAD']).exitCode !== 0) {
    // --no-ff: the histories diverged, so this needs a merge commit whatever merge.ff the host config sets.
    const merge = Bun.spawnSync(['git', '-C', cwd, 'merge', '--quiet', '--no-ff', '--no-edit', remote], { stdout: 'pipe', stderr: 'pipe' });
    if (merge.exitCode !== 0) {
      const conflicted = git(cwd, ['diff', '--name-only', '--diff-filter=U']) !== '';
      const said = `${merge.stdout.toString()}${merge.stderr.toString()}`.trim();
      Bun.spawnSync(['git', '-C', cwd, 'merge', '--abort']);
      git(cwd, ['checkout', '--quiet', back]);
      const unpushed = `${String(commits.length)} unpushed commit(s) (${commits.join(', ')})`;
      return {
        ok: 'false',
        reason: conflicted
          ? `${branch} holds ${unpushed} that conflict with origin/${branch}; this lap leaves the item`
          : `${branch} holds ${unpushed}, and merging origin/${branch} into them failed (${said}); this lap leaves the item`,
      };
    }
    merged = `, merged origin/${branch} into it`;
  }
  if (onOrigin) git(cwd, ['branch', '--quiet', `--set-upstream-to=origin/${branch}`, branch]);
  const detached = held.length > 0 ? `; detached ${held.join(', ')}` : '';
  return {
    ok: 'true',
    reason: `adopted ${branch} at ${tip.slice(0, 7)} with ${String(commits.length)} commit(s) an ended run left unpushed (${commits.join(', ')})${merged}${detached}`,
  };
}

/**
 * Detach the holders, then take `branch` here with a normal checkout, which git refuses while any
 * other worktree has it, and only then move it to origin's commit. The move happens only while the
 * tip is still `tip` (empty: the branch must not exist yet): a commit that landed on the branch
 * after the check, or a worktree that took it meanwhile, leaves the branch as it is and the lap
 * leaves the item. A holder is a run that ended; the claim this lap holds keeps live runs away.
 */
export function moveBranch(branch: string, tip: string, held: readonly string[], cwd: string): { ok: 'true' | 'false'; reason: string } {
  for (const worktree of held) git(worktree, ['checkout', '--quiet', '--detach']);
  const target = git(cwd, ['rev-parse', `refs/remotes/origin/${branch}`]);
  const before = git(cwd, ['rev-parse', 'HEAD']);
  const back = Bun.spawnSync(['git', '-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { stdout: 'pipe' }).stdout.toString().trim() || before;
  const take = tip === '' ? ['checkout', '--quiet', '-b', branch, `refs/remotes/origin/${branch}`] : ['checkout', '--quiet', branch];
  const taken = Bun.spawnSync(['git', '-C', cwd, ...take], { stderr: 'pipe' });
  if (taken.exitCode !== 0) {
    return { ok: 'false', reason: `${branch} could not be checked out here (${taken.stderr.toString().trim()}); this lap leaves the item` };
  }
  const now = git(cwd, ['rev-parse', 'HEAD']);
  if (tip !== '' && now !== tip) {
    git(cwd, ['checkout', '--quiet', back]);
    return { ok: 'false', reason: `${branch} moved while this lap checked it (now ${now.slice(0, 7)}); this lap leaves the item` };
  }
  // The branch has nothing origin lacks (checked above) and is ours alone now, so this loses nothing.
  git(cwd, ['reset', '--quiet', '--keep', target]);
  git(cwd, ['branch', '--quiet', `--set-upstream-to=origin/${branch}`, branch]);
  const detached = held.length > 0 ? `; detached ${held.join(', ')}` : '';
  return { ok: 'true', reason: `checked out ${branch} at ${target.slice(0, 7)}${detached}` };
}

function checkout(): void {
  const url = trimmed(process.env.INPUTS_PR);
  const { pr } = viewPr(pullRefOf(url), forgeSource());
  if (pr.state !== 'open') {
    emit({ ok: 'false', branch: pr.head, reason: `${url} is ${pr.state}; there is nothing to continue` });
    return;
  }
  const origin = canonicalRepoOfOrigin(git(process.cwd(), ['remote', 'get-url', 'origin']));
  if (pr.head_repo === null || !sameRepo(pr.head_repo, origin)) {
    emit({ ok: 'false', branch: pr.head, reason: `${url} has its head outside ${origin.path}; this loop pushes to origin only` });
    return;
  }
  const items = [...new Set([trimmed(process.env.INPUTS_TARGET), url].filter(item => item !== ''))];
  const bodies = items.flatMap(item => comments(workItem(item)).map(comment => (typeof comment.body === 'string' ? comment.body : '')));
  emit({ ...takeBranch(pr.head, process.cwd(), receiptIn(bodies, run => runEnded(run))), branch: pr.head });
}

if (import.meta.main) {
  try {
    checkout();
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
}
