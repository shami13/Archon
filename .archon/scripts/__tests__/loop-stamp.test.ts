/**
 * The loop's review stamp node (`loop/scripts/stamp.ts`) against a real git origin, a scripted
 * stamp command and a stand-in `gh`, and the merge gate's reading of its result.
 */
import { describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { stampRefusal } from '../../workflows/sdlc/.shared/merge-gate';

const trackTempRoot = trackTempRoots();
const SCRIPT = join(import.meta.dir, '../../workflows/sdlc/loop/scripts/stamp.ts');
const PR = 'https://github.com/o/r/pull/7';

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A checkout whose origin has one commit, a `gh` that reports `FAKE_PR_HEAD`, and a stamp command that logs what it saw. */
function setup(): { checkout: string; head: string; bin: string; log: string; command: string } {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'loop-stamp-')));
  git(root, 'init', '--quiet', '--bare', 'origin.git');
  git(root, 'clone', '--quiet', 'origin.git', 'checkout');
  const checkout = join(root, 'checkout');
  writeFileSync(join(checkout, 'a.txt'), 'a');
  git(checkout, 'add', 'a.txt');
  git(checkout, 'commit', '--quiet', '-m', 'a');
  git(checkout, 'push', '--quiet', 'origin', 'HEAD:refs/heads/feature');
  const head = git(checkout, 'rev-parse', 'HEAD');
  // The run's checkout has moved on (the app check merges the default branch in); the stamp must not see it.
  writeFileSync(join(checkout, 'a.txt'), 'the run checkout moved on');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "$FAKE_PR_HEAD"\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const log = join(root, 'stamp.log');
  writeFileSync(join(root, 'stamp.sh'), `#!/bin/sh\necho "$(git rev-parse HEAD) $(cat a.txt) $*" > "${log}"\necho "finding: P1 it breaks"\nexit "$STAMP_EXIT"\n`);
  return { checkout, head, bin, log, command: `sh ${join(root, 'stamp.sh')}` };
}

function stamp(
  s: ReturnType<typeof setup>,
  opts: { exit: number; prHead?: string; pr?: string }
): { status: string; head: string; output: string } {
  const result = Bun.spawnSync(['bun', SCRIPT], {
    cwd: s.checkout,
    env: {
      ...process.env,
      PATH: `${s.bin}:${process.env.PATH ?? ''}`,
      INPUTS_STAMP_COMMAND: s.command,
      INPUTS_PR: opts.pr ?? PR,
      INPUTS_HEAD: s.head,
      FAKE_PR_HEAD: opts.prHead ?? s.head,
      STAMP_EXIT: String(opts.exit),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString()) as { status: string; head: string; output: string };
}

describe('loop stamp node', () => {
  it('runs the command on the exact head with the pull request URL, and reports approval', () => {
    const s = setup();
    expect(stamp(s, { exit: 0 })).toMatchObject({ status: 'approved', pr: PR, head: s.head });
    expect(readFileSync(s.log, 'utf8').trim()).toBe(`${s.head} a ${PR}`);
    expect(git(s.checkout, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('reports blocking findings with their text, and any other exit as unavailable', () => {
    const s = setup();
    const found = stamp(s, { exit: 1 });
    expect(found.status).toBe('findings');
    expect(found.output).toContain('finding: P1 it breaks');
    expect(stamp(s, { exit: 2 }).status).toBe('unavailable');
  });

  it('approves no head when the pull request moved while it ran', () => {
    const s = setup();
    const moved = stamp(s, { exit: 0, prHead: 'b'.repeat(40) });
    expect(moved.status).toBe('unavailable');
    expect(moved.output).toContain('covers no head');
  });

  it('runs nothing without a pull request', () => {
    const s = setup();
    expect(stamp(s, { exit: 0, pr: '' }).status).toBe('unavailable');
    expect(existsSync(s.log)).toBe(false);
  });
});

describe('merge gate on the review stamp', () => {
  const sha = 'c'.repeat(40);
  const result = (status: string, head = sha): string => JSON.stringify({ status, pr: PR, head, output: '' });

  it('passes only an approval of the head it merges', () => {
    expect(stampRefusal(result('approved'), sha, PR, true)).toBeNull();
    expect(stampRefusal(result('approved', 'd'.repeat(40)), sha, PR, true)).toContain('not cccccccccccc');
    expect(stampRefusal(result('findings'), sha, PR, true)).toContain('did not approve');
    expect(stampRefusal(result('unavailable'), sha, PR, true)).toContain('did not approve');
  });

  it('passes only an approval of the pull request it merges', () => {
    expect(stampRefusal(result('approved'), sha, 'https://github.com/O/R/pull/7', true)).toBeNull();
    expect(stampRefusal(result('approved'), sha, 'https://github.com/o/r/pull/8', true)).toContain('ran on');
    expect(stampRefusal(JSON.stringify({ status: 'approved', head: sha }), sha, PR, true)).toContain('ran on');
  });

  it('refuses a missing result only when the caller set a stamp command', () => {
    expect(stampRefusal('', sha, PR, true)).toBe('the review stamp did not run');
    expect(stampRefusal('', sha, PR, false)).toBeNull();
  });
});

describe('stamp gate after the review', () => {
  const GATE = join(import.meta.dir, '../../workflows/sdlc/loop/scripts/stamp-gate.ts');
  const sha = 'e'.repeat(40);

  function gate(outcome: string, stamp: string, prHead = sha): { result: { ok: boolean; reason: string }; comments: string } {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'loop-stamp-gate-')));
    const log = join(root, 'gh.log');
    writeFileSync(join(root, 'gh'), `#!/bin/sh\n[ "$2" = view ] && { echo "$FAKE_PR_HEAD"; exit 0; }\nprintf '%s\\n' "$*" >> "${log}"\n`);
    chmodSync(join(root, 'gh'), 0o755);
    const run = Bun.spawnSync(['bun', GATE], {
      cwd: root,
      env: { ...process.env, PATH: `${root}:${process.env.PATH ?? ''}`, INPUTS_STAMP: stamp, INPUTS_OUTCOME: outcome, INPUTS_SHA: sha, INPUTS_PR: PR, INPUTS_ROUTE: 'complex', FAKE_PR_HEAD: prHead },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(run.exitCode).toBe(0);
    return { result: JSON.parse(run.stdout.toString()) as { ok: boolean; reason: string }, comments: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  }
  const stamped = (status: string, head = sha): string => JSON.stringify({ status, pr: PR, head, output: '' });

  it('lets an approval of the stamped head stand, and ignores outcomes that approve nothing', () => {
    expect(gate('approved', stamped('approved'))).toEqual({ result: { ok: true, reason: `the review stamp approved ${sha}` }, comments: '' });
    expect(gate('sent-back', stamped('findings')).comments).toBe('');
  });

  it('withdraws an approval or merge of a head the stamp did not approve', () => {
    for (const [outcome, stamp] of [
      ['approved', stamped('findings')],
      ['approved', stamped('unavailable')],
      ['merge', stamped('approved', 'f'.repeat(40))],
      ['approved', ''],
      ['approved', JSON.stringify({ status: 'approved', pr: 'https://github.com/o/r/pull/8', head: sha, output: '' })],
    ]) {
      const { result, comments } = gate(outcome, stamp);
      expect(result.ok).toBe(false);
      expect(comments).toContain(`pr comment ${PR} --body Loop review: review unavailable (route: complex)`);
    }
  });

  it('withdraws an approval when the pull request moved past the stamped head', () => {
    for (const prHead of ['a'.repeat(40), '']) {
      const { result, comments } = gate('approved', stamped('approved'), prHead);
      expect(result.ok).toBe(false);
      expect(comments).toContain(`pr comment ${PR} --body Loop review: review unavailable (route: complex)`);
    }
  });
});
