/**
 * Put the run's checkout on the branch of the pull request a `continue` move finishes.
 *
 * Another worktree may have that branch checked out: a run that failed or ended. Commits that
 * only this machine has are adopted when a kept claim (the note a run's release leaves as it ends)
 * names the branch at its current tip, the host's run store says that run is terminal now, and any
 * worktree holding the branch is that run's own, which proves nobody works on it now; a claim expiring by age proves nothing, as a run may outlive it. Adopted, the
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
import { realpathSync } from 'node:fs';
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
 * commit, from a run that has ended and whose worktree is the only one holding the branch:
 * positive evidence that nobody is working on that branch now.
 */
export type KeptReceipt = (branch: string, commit: string, holders: readonly string[]) => boolean;

/** A run as the host's run store gives it: its state and the worktree it ran in. */
export interface RunRecord {
  readonly status: string;
  readonly workingPath: string;
}

/**
 * The states that prove a run stopped; a resumed run is `running` again. Not `cancelled`: the host
 * cancels cooperatively, so a cancelled run's executor may still be finishing a command in its worktree.
 */
const TERMINAL = new Set(['completed', 'failed']);

function same(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return left === right;
  }
}

/**
 * A kept-claim receipt read from the comments' bodies (the work item's and the pull request's). The
 * note alone is history: a failed run can be resumed at the same tip and leave it unchanged, and a
 * later lap may hold the branch since. So the run it names must be terminal now in the host's run
 * store (`read`), and every worktree holding the branch must be that run's own.
 */
export function receiptIn(
  bodies: readonly string[],
  read: (run: string) => RunRecord | undefined,
  live: () => readonly string[] | undefined
): KeptReceipt {
  return (branch, commit, holders) =>
    bodies.some(body => {
      if (!body.startsWith(CLAIM_PREFIX) || !body.includes(KEPT_NOTE)) return false;
      if (!body.includes(`${branch} has `) || !body.includes(commit)) return false;
      const run = read(body.slice(CLAIM_PREFIX.length).split(/\s/, 1)[0] ?? '');
      if (run === undefined || !TERMINAL.has(run.status) || !holders.every(holder => same(holder, run.workingPath))) return false;
      // The ended run's worktree may have been reused by a run that is live now, or cancelled and still finishing.
      const busy = holders.length === 0 ? [] : live();
      return busy !== undefined && !holders.some(holder => busy.some(path => same(path, holder)));
    });
}

/**
 * The host's states of a run not proven stopped: those not ended; `cancelled`, as the host cancels
 * cooperatively and a cancelled executor may still be finishing a command in its worktree; and a
 * failed run awaiting its quota continuation (`effectiveStatus`), which is woken in place.
 */
const LIVE = ['pending', 'running', 'paused', 'cancelled', 'awaiting-resume'];

/**
 * The worktrees of every run the host has not proven stopped (`LIVE`), from one complete listing
 * (`workflow runs --all --json`, filtered here, so no run slips between two reads), or undefined
 * when the host cannot be asked or the listing is short of its `total`: a partial list proves nothing.
 */
export function hostLivePaths(command = process.env.ARCHON_CLI_COMMAND, cwd = primaryCheckout()): string[] | undefined {
  try {
    const parts = JSON.parse(command ?? '') as unknown;
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every(part => typeof part === 'string' && part !== '')) return undefined;
    const result = Bun.spawnSync([...(parts as string[]), 'workflow', 'runs', '--all', '--limit', '1000000', '--json'], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) return undefined;
    const listed = JSON.parse(result.stdout.toString()) as { runs?: unknown; total?: unknown };
    if (!Array.isArray(listed.runs) || typeof listed.total !== 'number' || listed.runs.length < listed.total) return undefined;
    const runs = listed.runs as { id?: unknown; status?: unknown; working_path?: unknown; metadata?: unknown; adopted_from_run_id?: unknown }[];
    const pathOf = new Map(runs.map(run => [run.id, run.working_path]));
    const paths: string[] = [];
    for (const run of runs) {
      if (!LIVE.includes(effectiveStatus(run))) continue;
      if (typeof run.working_path === 'string') paths.push(run.working_path);
      // A native adoption (`run --adopt`) reserves the adopted run's worktree before it records its own
      // path; a supersession (`--supersedes`, continuation mode `supersede`) starts in a fresh checkout instead.
      if (typeof run.adopted_from_run_id === 'string' && run.adopted_from_run_id !== '' && continuationMode(run) !== 'supersede') {
        if (!pathOf.has(run.adopted_from_run_id)) return undefined;
        const reserved = pathOf.get(run.adopted_from_run_id);
        if (typeof reserved === 'string') paths.push(reserved);
      }
    }
    return paths;
  } catch {
    return undefined;
  }
}

/**
 * The primary checkout of the repository `cwd` belongs to. The host CLI is asked from there: a lap's
 * worktree lacks the repository's ignored env files, so asked from the worktree it could resolve a
 * different run store than the host's.
 */
// shortcut: a host whose run store is chosen by env the target repository's own env files override
// (PostgreSQL host, target .env naming DATABASE_URL) reads another store here; the run is then not
// found and adoption is refused, which is the pre-#22 behaviour. Upgrade by passing the host's
// resolved store to the CLI if such a host ever runs this loop.
export function primaryCheckout(cwd = process.cwd()): string {
  const common = Bun.spawnSync(['git', '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { stdout: 'pipe' });
  const dir = common.stdout.toString().trim();
  return common.exitCode === 0 && dir.endsWith('/.git') ? dir.slice(0, -'/.git'.length) : cwd;
}

/**
 * The state a listed run counts as here. A `failed` run with a quota continuation not yet triggered
 * (`metadata.scheduled_resume` without `triggeredAt`) is woken in place later, so it has not stopped.
 */
export function effectiveStatus(run: { status?: unknown; metadata?: unknown }): string {
  const status = typeof run.status === 'string' ? run.status : '';
  const metadata = run.metadata !== null && typeof run.metadata === 'object' ? (run.metadata as Record<string, unknown>) : {};
  const scheduled = metadata.scheduled_resume;
  const pending = scheduled !== null && typeof scheduled === 'object' && !('triggeredAt' in scheduled);
  return status === 'failed' && pending ? 'awaiting-resume' : status;
}

/** The continuation mode a run was started with (`metadata.continuation.mode`), or '' when none. */
function continuationMode(run: { metadata?: unknown }): string {
  const metadata = run.metadata !== null && typeof run.metadata === 'object' ? (run.metadata as Record<string, unknown>) : {};
  const continuation = metadata.continuation;
  if (continuation === null || typeof continuation !== 'object') return '';
  const mode = (continuation as Record<string, unknown>).mode;
  return typeof mode === 'string' ? mode : '';
}

/**
 * A run as the host reads it (`<ARCHON_CLI_COMMAND> workflow get <run> --json`), so the host keeps
 * choosing the store and its path. Undefined when the run is unknown or the host cannot be asked.
 */
export function hostRun(run: string, command = process.env.ARCHON_CLI_COMMAND, cwd = primaryCheckout()): RunRecord | undefined {
  // An id is a hex string or a UUID; anything else, such as a leading `-`, never reaches argv.
  if (!/^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/.test(run)) return undefined;
  try {
    const parts = JSON.parse(command ?? '') as unknown;
    if (!Array.isArray(parts) || parts.length === 0 || !parts.every(part => typeof part === 'string' && part !== '')) return undefined;
    const result = Bun.spawnSync([...(parts as string[]), 'workflow', 'get', run, '--json'], { cwd, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) return undefined;
    const found = JSON.parse(result.stdout.toString()) as { status?: unknown; working_path?: unknown; metadata?: unknown };
    if (typeof found.status !== 'string') return undefined;
    return { status: effectiveStatus(found), workingPath: typeof found.working_path === 'string' ? found.working_path : '' };
  } catch {
    return undefined;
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
  const ended = parts.commits.length > 0 && kept(branch, parts.commits[0], held);
  if (parts.listed && parts.dirty.length === 0 && ended) return adoptBranch(branch, tip, held, parts.commits, cwd);
  const unsaved = unsavedWork(branch, held, cwd);
  if (unsaved !== undefined) {
    const where = held.length > 0 ? ` (checked out in ${held.join(', ')})` : '';
    const proof = parts.commits.length > 0 && !ended ? '; no kept claim shows that the run that made it ended at this tip and that no other worktree holds it' : '';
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
  emit({ ...takeBranch(pr.head, process.cwd(), receiptIn(bodies, run => hostRun(run), () => hostLivePaths())), branch: pr.head });
}

if (import.meta.main) {
  try {
    checkout();
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
}
