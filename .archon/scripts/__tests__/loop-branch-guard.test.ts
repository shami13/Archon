/**
 * One branch, one worktree: a lap never takes a branch another run's worktree holds with work
 * no remote has, and a run that leaves such work keeps its claim. The 2026-11-22 sequence: a
 * failed run committed on the pull request's branch and never pushed; the next lap continuing
 * that pull request forced a second worktree onto the branch and moved it under the first.
 * Also the 2026-11-23 one: a continue move that committed nothing failed pre-review because
 * its checkout stayed on its own branch.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { trackTempRoots } from '@archon/paths/test-utils';
import { CLAIM_PREFIX, KEPT_NOTE } from '../../workflows/sdlc/.shared/claims';
import { pushesCommit } from '../../workflows/sdlc/.shared/builder-report';
import { holders } from '../../workflows/sdlc/.shared/held-branch';
import { workability } from '../../workflows/sdlc/.shared/workable';
import { effectiveStatus, hostLivePaths, hostRun, moveBranch, primaryCheckout, receiptIn, takeBranch } from '../../workflows/sdlc/loop/scripts/checkout';
import { gateCause, keptClaim, leftBehind } from '../../workflows/sdlc/loop/scripts/release';

const trackTempRoot = trackTempRoots();
const PRE_REVIEW = join(import.meta.dir, '../../workflows/sdlc/loop/scripts/pre-review.ts');

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(cwd: string, message: string): string {
  writeFileSync(join(cwd, 'file.txt'), message);
  git(cwd, 'add', 'file.txt');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', '--short', 'HEAD');
}

/**
 * origin with `main` and the pull request's branch `feat`; the clone's worktree `earlier` (a run
 * that failed) has `feat` checked out, and `lap` (the new run) sits on its own branch.
 */
function repository(): { root: string; earlier: string; lap: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-branch-guard-')));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', join(root, 'origin.git'), 'main');
  const main = join(root, 'main');
  commit(main, 'base');
  git(main, 'push', '-q', 'origin', 'HEAD:main');
  git(main, 'push', '-q', 'origin', 'HEAD:feat');
  git(main, 'fetch', '-q', 'origin');
  const earlier = join(root, 'earlier');
  const lap = join(root, 'lap');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', earlier, 'origin/feat');
  git(main, 'worktree', 'add', '-q', '-b', 'lap-2', lap, 'origin/main');
  return { root, earlier, lap };
}

/** The kept claim a run's release leaves when it ends with `newest` unpushed on `feat`. */
function kept(newest: string): string {
  return `${CLAIM_PREFIX}run-1\n\nRoute: continue${KEPT_NOTE}feat has 1 commit(s) no origin ref has: ${newest}.`;
}

describe('pushesCommit', () => {
  it('is a named commit the builder wants published, and nothing else', () => {
    expect(pushesCommit('BRANCH: b\nCOMMIT: abc1234\nPUBLISH: yes')).toBe(true);
    expect(pushesCommit('BRANCH: b\nCOMMIT: abc1234')).toBe(true);
    expect(pushesCommit('BRANCH: b\nCOMMIT: none\nPUBLISH: yes')).toBe(false);
    expect(pushesCommit('BRANCH: b\nCOMMIT: abc1234\nPUBLISH: no, the owner decides')).toBe(false);
  });
});

describe('takeBranch', () => {
  it("adopts an ended run's unpushed commit at the local tip, detaching its clean worktree (#22)", () => {
    const { earlier, lap } = repository();
    const unpushed = commit(earlier, 'fix');
    const tip = git(earlier, 'rev-parse', 'feat');
    const result = takeBranch('feat', lap, receiptIn([kept(unpushed)], () => ({ status: 'failed', workingPath: earlier }), () => []));
    expect(result.ok).toBe('true');
    expect(result.reason).toContain(`adopted feat at ${tip.slice(0, 7)} with 1 commit(s)`);
    expect(result.reason).toContain(unpushed);
    expect(result.reason).toContain(`detached ${earlier}`);
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(lap, 'rev-parse', 'HEAD')).toBe(tip);
    expect(git(earlier, 'rev-parse', 'HEAD')).toBe(tip);
    expect(holders('feat', lap)).toEqual([]);
  });

  it('leaves unpushed work whose run left no kept claim at this tip: it may still be working', () => {
    const { earlier, lap } = repository();
    const first = commit(earlier, 'fix');
    for (const receipt of [receiptIn([], () => undefined, () => []), receiptIn([`${CLAIM_PREFIX}run-1 Route: continue`], () => ({ status: 'failed', workingPath: earlier }), () => [])]) {
      const result = takeBranch('feat', lap, receipt);
      expect(result.ok).toBe('false');
      expect(result.reason).toContain('no kept claim shows that the run that made it ended at this tip');
    }
    // A kept note from before the run committed again names an older tip.
    const later = commit(earlier, 'later fix');
    const stale = takeBranch('feat', lap, receiptIn([kept(first)], () => ({ status: 'failed', workingPath: earlier }), () => []));
    expect(stale.ok).toBe('false');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(earlier, 'rev-parse', '--short', 'HEAD')).toBe(later);
  });

  it('leaves the branch of a run resumed at an unchanged tip: its old kept claim is not proof it stopped', () => {
    const { earlier, lap } = repository();
    const tip = commit(earlier, 'fix');
    const result = takeBranch('feat', lap, receiptIn([kept(tip)], () => ({ status: 'running', workingPath: earlier }), () => []));
    expect(result.ok).toBe('false');
    // A cancelled run may still be finishing a command: cancellation is cooperative.
    const cancelled = takeBranch('feat', lap, receiptIn([kept(tip)], () => ({ status: 'cancelled', workingPath: earlier }), () => []));
    expect(cancelled.ok).toBe('false');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
  });

  it("leaves a branch another run's worktree holds, even with an older run's ended receipt", () => {
    const { earlier, lap } = repository();
    const tip = commit(earlier, 'fix');
    // Run A ended elsewhere; `earlier` is now a later adopter still at that tip.
    const result = takeBranch('feat', lap, receiptIn([kept(tip)], () => ({ status: 'failed', workingPath: '/gone/run-a' }), () => []));
    expect(result.ok).toBe('false');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
  });

  it("leaves an ended run's worktree that a live run reuses now, or when the host cannot list live runs", () => {
    const { root, earlier, lap } = repository();
    const script = (name: string, body: string): string => {
      const path = join(root, name);
      writeFileSync(path, `#!/bin/sh\ncat <<'JSON'\n${body}\nJSON\n`, { mode: 0o755 });
      return JSON.stringify([path]);
    };
    const tip = commit(earlier, 'fix');
    const ended = (): { status: string; workingPath: string } => ({ status: 'failed', workingPath: earlier });
    expect(takeBranch('feat', lap, receiptIn([kept(tip)], ended, () => [earlier])).ok).toBe('false');
    // Run A failed and left the receipt; run B reused A's worktree and was cancelled while a command still ran.
    const cancelledReuser = takeBranch('feat', lap, receiptIn([kept(tip)], ended, () => hostLivePaths(script('reuser.sh', JSON.stringify({ total: 1, runs: [{ status: 'cancelled', working_path: earlier }] })))));
    expect(cancelledReuser.ok).toBe('false');
    expect(takeBranch('feat', lap, receiptIn([kept(tip)], ended, () => undefined)).ok).toBe('false');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
  });

  it.each([[false], [true]])('merges origin in when the unpushed branch and origin diverged (merge.ff=only: %p)', ffOnly => {
    const { root, earlier, lap } = repository();
    git(lap, 'config', 'user.name', 't');
    git(lap, 'config', 'user.email', 't@example.com');
    git(lap, 'config', 'commit.gpgsign', 'false');
    if (ffOnly) git(lap, 'config', 'merge.ff', 'only');
    const local = commit(earlier, 'local fix');
    git(earlier, 'checkout', '-q', '--detach');
    const other = join(root, 'other');
    git(root, 'clone', '-q', join(root, 'origin.git'), other);
    git(other, 'checkout', '-q', 'feat');
    writeFileSync(join(other, 'other.txt'), 'elsewhere');
    git(other, 'add', 'other.txt');
    git(other, 'commit', '-q', '-m', 'pushed elsewhere');
    const remote = git(other, 'rev-parse', '--short', 'HEAD');
    git(other, 'push', '-q', 'origin', 'feat');
    const result = takeBranch('feat', lap, receiptIn([kept(local)], () => ({ status: 'failed', workingPath: earlier }), () => []));
    expect(result.ok).toBe('true');
    expect(result.reason).toContain('merged origin/feat into it');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(spawnSync('git', ['merge-base', '--is-ancestor', local, 'HEAD'], { cwd: lap }).status).toBe(0);
    expect(spawnSync('git', ['merge-base', '--is-ancestor', remote, 'HEAD'], { cwd: lap }).status).toBe(0);
  });

  it('leaves an unpushed branch that conflicts with origin, and moves nothing', () => {
    const { root, earlier, lap } = repository();
    git(lap, 'config', 'user.name', 't');
    git(lap, 'config', 'user.email', 't@example.com');
    git(lap, 'config', 'commit.gpgsign', 'false');
    const local = commit(earlier, 'local fix');
    git(earlier, 'checkout', '-q', '--detach');
    const other = join(root, 'other');
    git(root, 'clone', '-q', join(root, 'origin.git'), other);
    git(other, 'checkout', '-q', 'feat');
    commit(other, 'conflicting fix');
    git(other, 'push', '-q', 'origin', 'feat');
    const result = takeBranch('feat', lap, receiptIn([kept(local)], () => ({ status: 'failed', workingPath: earlier }), () => []));
    expect(result.ok).toBe('false');
    expect(result.reason).toContain('conflict with origin/feat');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
    expect(git(lap, 'rev-parse', '--short', 'feat')).toBe(local);
    expect(git(lap, 'status', '--porcelain')).toBe('');
  });

  it('does not count a commit as saved because a stale remote-tracking ref names it', () => {
    const { root, earlier, lap } = repository();
    const kept = commit(earlier, 'fix');
    git(earlier, 'push', '-q', 'origin', 'HEAD:archive');
    git(earlier, 'fetch', '-q', 'origin');
    // Another checkout deletes the branch on origin; this repository still has origin/archive cached.
    const other = join(root, 'other');
    git(root, 'clone', '-q', join(root, 'origin.git'), other);
    git(other, 'push', '-q', 'origin', '--delete', 'archive');
    git(earlier, 'checkout', '-q', '--detach');
    // Counted as saved, the branch would be reset to origin's commit and lose `kept`; it is adopted instead.
    const result = takeBranch('feat', lap, receiptIn([`${CLAIM_PREFIX}run-1${KEPT_NOTE}feat has 1 commit(s) no origin ref has: ${kept}.`], () => ({ status: 'failed', workingPath: earlier }), () => []));
    expect(result.ok).toBe('true');
    expect(result.reason).toContain('adopted feat');
    expect(result.reason).toContain(kept);
    expect(git(lap, 'rev-parse', '--short', 'HEAD')).toBe(kept);
  });

  it('proves nothing saved while origin cannot be listed', () => {
    const { root, earlier, lap } = repository();
    git(earlier, 'checkout', '-q', '--detach');
    git(lap, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    const result = takeBranch('feat', lap);
    expect(result.ok).toBe('false');
    expect(result.reason).toContain('origin could not be listed');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
  });

  it('leaves a branch whose holder has uncommitted changes', () => {
    const { earlier, lap } = repository();
    writeFileSync(join(earlier, 'file.txt'), 'half done');
    const result = takeBranch('feat', lap);
    expect(result.ok).toBe('false');
    expect(result.reason).toContain(`${earlier} has uncommitted changes`);
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
  });

  it('detaches a clean, pushed holder at its commit and checks the branch out at origin', () => {
    const { earlier, lap } = repository();
    commit(earlier, 'fix');
    git(earlier, 'push', '-q', 'origin', 'feat');
    const pushed = git(earlier, 'rev-parse', 'HEAD');
    const result = takeBranch('feat', lap);
    expect(result).toEqual({ ok: 'true', reason: expect.stringContaining(`detached ${earlier}`) as unknown as string });
    expect(git(earlier, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: earlier }).status).not.toBe(0);
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(lap, 'rev-parse', 'HEAD')).toBe(pushed);
    expect(holders('feat', lap)).toEqual([]);
  });

  it('keeps the branch where it is when a commit lands on it after the check', () => {
    const { earlier, lap } = repository();
    const checked = git(earlier, 'rev-parse', 'feat');
    const late = commit(earlier, 'late fix');
    const result = moveBranch('feat', checked, [earlier], lap);
    expect(result.ok).toBe('false');
    expect(result.reason).toContain('feat moved while this lap checked it');
    expect(git(lap, 'rev-parse', '--short', 'feat')).toBe(late);
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
  });

  it('never moves a branch a worktree took after the check', () => {
    const { earlier, lap } = repository();
    const checked = git(earlier, 'rev-parse', 'feat');
    // The snapshot saw no holder; `earlier` has the branch by the time it moves.
    const result = moveBranch('feat', checked, [], lap);
    expect(result.ok).toBe('false');
    expect(result.reason).toContain('could not be checked out here');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    expect(git(earlier, 'rev-parse', 'feat')).toBe(checked);
    expect(git(earlier, 'status', '--porcelain')).toBe('');
    expect(git(lap, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('lap-2');
  });

  it('takes a branch nobody holds, at the commit origin has now', () => {
    const { root, earlier, lap } = repository();
    git(earlier, 'checkout', '-q', '--detach');
    const other = join(root, 'other');
    git(root, 'clone', '-q', join(root, 'origin.git'), other);
    git(other, 'checkout', '-q', 'feat');
    const moved = commit(other, 'pushed elsewhere');
    git(other, 'push', '-q', 'origin', 'feat');
    expect(takeBranch('feat', lap).ok).toBe('true');
    expect(git(lap, 'rev-parse', '--short', 'HEAD')).toBe(moved);
  });
});

describe('release', () => {
  it('names a commit no remote has on a branch the run checked out, wherever its checkout is now', () => {
    const { earlier } = repository();
    const unpushed = commit(earlier, 'fix');
    // The app check leaves the checkout detached on a local merge.
    git(earlier, 'checkout', '-q', '--detach');
    expect(leftBehind(earlier)).toContain(`feat has 1 commit(s) no origin ref has: ${unpushed}`);
  });

  it('keeps nothing once the work is pushed', () => {
    const { earlier } = repository();
    commit(earlier, 'fix');
    git(earlier, 'push', '-q', 'origin', 'feat');
    expect(leftBehind(earlier)).toBeUndefined();
  });

  it('keeps the claim live and replaces an earlier note on a resumed run', () => {
    const body = `${CLAIM_PREFIX}run-1\n\nRoute: continue`;
    const first = keptClaim(body, 'feat has 1 commit(s) no origin ref has: 4f75080');
    expect(first.startsWith(`${CLAIM_PREFIX}run-1\n`)).toBe(true);
    expect(first).toContain('4f75080');
    const second = keptClaim(first, 'feat has 2 commit(s) no origin ref has: 9aa1111, 4f75080');
    expect(second).toContain('9aa1111');
    expect(second.match(/Kept as the run ended/g)).toHaveLength(1);
  });

  it('says why nothing was pushed and that a later lap adopts the work', () => {
    const body = keptClaim(`${CLAIM_PREFIX}run-1`, 'feat has 1 commit(s) no origin ref has: 4f75080', 'the pre-push review failed: codex: usage limit');
    expect(body).toContain('Nothing was pushed because the pre-push review failed: codex: usage limit.');
    expect(body).toContain('the next lap that continues the pull request adopts that work');
  });
});

describe('primaryCheckout', () => {
  it('names the main checkout from a lap worktree, where the host CLI is asked', () => {
    const { root, lap } = repository();
    expect(primaryCheckout(lap)).toBe(realpathSync(join(root, 'main')));
  });

  it('runs the host CLI from the checkout it is given', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-cwd-')));
    const cli = join(dir, 'cli.sh');
    writeFileSync(cli, '#!/bin/sh\nprintf \'{"status":"failed","working_path":"%s"}\' "$(pwd -P)"\n', { mode: 0o755 });
    expect(hostRun('07bbe00016645d8b654eb6ba39f63a22', JSON.stringify([cli]), dir)?.workingPath).toBe(realpathSync(dir));
  });
});

describe('effectiveStatus', () => {
  it('keeps a failed run that awaits its quota continuation from counting as stopped', () => {
    expect(effectiveStatus({ status: 'failed', metadata: { scheduled_resume: { reason: 'quota' } } })).toBe('awaiting-resume');
    expect(effectiveStatus({ status: 'failed', metadata: { scheduled_resume: { reason: 'quota', triggeredAt: 'x' } } })).toBe('failed');
    expect(effectiveStatus({ status: 'failed', metadata: {} })).toBe('failed');
    expect(effectiveStatus({ status: 'completed', metadata: { scheduled_resume: { reason: 'quota' } } })).toBe('completed');
  });

  it('refuses to adopt the branch of a failed run that a quota continuation will wake', () => {
    const { earlier, lap } = repository();
    const tip = commit(earlier, 'fix');
    const record = { status: effectiveStatus({ status: 'failed', metadata: { scheduled_resume: { reason: 'quota' } } }), workingPath: earlier };
    expect(takeBranch('feat', lap, receiptIn([kept(tip)], () => record, () => [])).ok).toBe('false');
    expect(git(earlier, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
  });
});

describe('hostRun', () => {
  it('asks the host CLI for the run, UUIDs included, and proves nothing when it cannot', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-host-')));
    const cli = join(dir, 'cli.sh');
    writeFileSync(
      cli,
      '#!/bin/sh\ncase "$3" in\n  3f2b8c1e-0d4a-4c7e-9b1a-2e5f6a7b8c9d) echo \'{"status":"failed","working_path":"/w/one"}\' ;;\n  *) echo unknown >&2; exit 1 ;;\nesac\n',
      { mode: 0o755 }
    );
    const command = JSON.stringify([cli]);
    expect(hostRun('3f2b8c1e-0d4a-4c7e-9b1a-2e5f6a7b8c9d', command)).toEqual({ status: 'failed', workingPath: '/w/one' });
    expect(hostRun('07bbe00016645d8b654eb6ba39f63a22', command)).toBeUndefined();
    expect(hostRun('--help-me-please', command)).toBeUndefined();
    expect(hostRun('3f2b8c1e-0d4a-4c7e-9b1a-2e5f6a7b8c9d', undefined)).toBeUndefined();
  });

  it('reads live worktrees from one complete listing, and proves nothing from a failed or partial one', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-live-')));
    const script = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\ncat <<'JSON'\n${body}\nJSON\n`, { mode: 0o755 });
      return JSON.stringify([path]);
    };
    const runs = [
      { status: 'running', working_path: '/w/live' },
      { status: 'paused', working_path: '/w/ci' },
      { status: 'pending', working_path: '/w/next' },
      { status: 'cancelled', working_path: '/w/stopping' },
      { status: 'failed', working_path: '/w/ended' },
      { status: 'completed', working_path: '/w/done' },
      { status: 'failed', working_path: '/w/quota', metadata: { scheduled_resume: { reason: 'quota', resumeAt: '2026-12-01T07:43:00Z' } } },
      { status: 'failed', working_path: '/w/woken', metadata: { scheduled_resume: { reason: 'quota', triggeredAt: '2026-12-01T07:43:05Z' } } },
    ];
    expect(hostLivePaths(script('all.sh', JSON.stringify({ total: 8, runs })))).toEqual(['/w/live', '/w/ci', '/w/next', '/w/stopping', '/w/quota']);
    expect(hostLivePaths(script('short.sh', JSON.stringify({ total: 9, runs })))).toBeUndefined();
    expect(hostLivePaths(script('untotalled.sh', JSON.stringify({ runs })))).toBeUndefined();
    const broken = join(dir, 'broken.sh');
    writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(hostLivePaths(JSON.stringify([broken]))).toBeUndefined();
  });

  it('counts the worktree a pending native adoption reserves before it records its own path', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-adopt-')));
    const script = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\ncat <<'JSON'\n${body}\nJSON\n`, { mode: 0o755 });
      return JSON.stringify([path]);
    };
    const ended = { id: 'aaaa1111', status: 'failed', working_path: '/w/ended' };
    const adopter = { id: 'bbbb2222', status: 'pending', working_path: null, adopted_from_run_id: 'aaaa1111' };
    expect(hostLivePaths(script('adopt.sh', JSON.stringify({ total: 2, runs: [ended, adopter] })))).toEqual(['/w/ended']);
    // The adopted run is not in the listing: its reservation can't be read, which proves nothing.
    expect(hostLivePaths(script('orphan.sh', JSON.stringify({ total: 1, runs: [adopter] })))).toBeUndefined();
    // An adopted run that never recorded a worktree reserves nothing.
    const pathless = { id: 'aaaa1111', status: 'failed', working_path: null };
    expect(hostLivePaths(script('pathless.sh', JSON.stringify({ total: 2, runs: [pathless, adopter] })))).toEqual([]);
  });

  it('reserves nothing for a supersession, which starts in a fresh checkout, but keeps its own path', () => {
    const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-supersede-')));
    const script = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/sh\ncat <<'JSON'\n${body}\nJSON\n`, { mode: 0o755 });
      return JSON.stringify([path]);
    };
    const supersede = { metadata: { continuation: { mode: 'supersede' } }, adopted_from_run_id: 'aaaa1111' };
    const ended = { id: 'aaaa1111', status: 'failed', working_path: '/w/ended' };
    const fresh = { id: 'bbbb2222', status: 'running', working_path: '/w/fresh', ...supersede };
    expect(hostLivePaths(script('with.sh', JSON.stringify({ total: 2, runs: [ended, fresh] })))).toEqual(['/w/fresh']);
    const starting = { id: 'cccc3333', status: 'pending', working_path: null, ...supersede };
    expect(hostLivePaths(script('without.sh', JSON.stringify({ total: 1, runs: [starting] })))).toEqual([]);
  });
});

describe('gateCause', () => {
  function records(): string {
    return trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-gate-cause-')));
  }

  it('names a failed review, such as Codex over its limit', () => {
    const dir = records();
    writeFileSync(join(dir, 'failed.json'), JSON.stringify({ error: 'codex exited 1: usage limit reached' }));
    expect(gateCause(dir)).toBe("the pre-push review failed: Codex reported a usage limit (details in the run's pre-review/failed.json)");
  });

  it('never copies the raw error, which can carry a credential, into the claim', () => {
    const dir = records();
    const leak = "fatal: could not read Password for 'https://ghp_secret123@github.com': terminal prompts disabled";
    writeFileSync(join(dir, 'failed.json'), JSON.stringify({ error: leak }));
    expect(gateCause(dir)).toBe("the pre-push review failed before a verdict (details in the run's pre-review/failed.json)");
    expect(keptClaim(`${CLAIM_PREFIX}run-1`, 'feat has 1 commit(s)', gateCause(dir))).not.toContain('ghp_secret123');
  });

  it("names the last review's blocking findings", () => {
    const dir = records();
    const findings = [
      { priority: 'P1', title: 'Drops the saved list' },
      { priority: 'P3', title: 'Naming' },
    ];
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ head: 'abcdef1234567', findings }));
    expect(gateCause(dir)).toBe('Codex still had 1 blocking finding(s) on abcdef1 after the last round: P1 Drops the saved list');
  });

  it('says nothing without records, or when the last review was clean', () => {
    const dir = records();
    expect(gateCause(dir)).toBe('');
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ head: 'abcdef1', findings: [{ priority: 'P3', title: 'Naming' }] }));
    expect(gateCause(dir)).toBe('');
  });
});

describe('the launch gate', () => {
  it('leaves a kept claim of an ended run live instead of releasing it', () => {
    const now = Date.now();
    const comment = (body: string): { body: string; createdAt: string; url: string } => ({
      body,
      createdAt: new Date(now - 3_600_000).toISOString(),
      url: 'https://github.com/example/app/issues/3#issuecomment-1',
    });
    const kept = keptClaim(`${CLAIM_PREFIX}run-1\n\nRoute: simple`, 'feat has 1 commit(s) no origin ref has: 4f75080');
    const board = (body: string): Parameters<typeof workability>[0] => ({
      issues: [{ number: 3, title: 'item', body: '', labels: [], comments: [comment(body)] }],
      pulls: [],
    });
    const result = workability(board(kept), 6, now, new Set(['run-1']));
    expect(result.ended).toEqual([]);
    expect(result.claims).toEqual([{ kind: 'issue', number: 3, run: 'run-1' }]);
    expect(result.workable).toEqual([]);
    // A claim the run never released is still a missed release.
    expect(workability(board(`${CLAIM_PREFIX}run-1\n\nRoute: simple`), 6, now, new Set(['run-1'])).ended).toHaveLength(1);
  });
});

describe('pre-review on a checkout off the builder branch', () => {
  function preReview(cwd: string, builder: string): { status: number | null; stdout: string; stderr: string } {
    const artifacts = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-branch-guard-artifacts-')));
    const result = spawnSync(process.execPath, [PRE_REVIEW], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ARTIFACTS_DIR: artifacts, INPUTS_BUILDER: builder, INPUTS_PR: '', INPUTS_TARGET: '' },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('passes a move that committed nothing', () => {
    const { lap } = repository();
    const run = preReview(lap, 'BRANCH: feat\nCOMMIT: none\nPR: https://github.com/example/app/pull/7\nPUBLISH: yes');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout) as { clean: string }).toMatchObject({ clean: 'true' });
  });

  it('still refuses a real commit', () => {
    const { lap } = repository();
    const run = preReview(lap, `BRANCH: feat\nCOMMIT: ${git(lap, 'rev-parse', 'HEAD')}\nPUBLISH: yes`);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("the checkout is on lap-2, not on the builder's branch feat");
  });
});
