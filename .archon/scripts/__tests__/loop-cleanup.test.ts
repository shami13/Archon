/**
 * The loop's last node deletes any build tree the app check left among the run's
 * artifacts (seen: 3.5 GB of Android build kept two days as evidence), keeps the
 * evidence itself, and then runs the caller's own cleanup when one is given.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();

interface Node {
  id: string;
  bash?: string;
}
const loop = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, '../../workflows/sdlc/loop/archon-loop.yaml'), 'utf8')
) as { nodes: Node[] };
const script = loop.nodes.find(node => node.id === 'cleanup')?.bash ?? '';

function run(artifacts: string, cleanup: string): { ok: unknown; cwd: string } {
  const cwd = trackTempRoot(mkdtempSync(join(tmpdir(), 'loop-cleanup-checkout-')));
  const result = Bun.spawnSync(['bash', '-c', script], {
    cwd,
    env: { ...process.env, ARTIFACTS_DIR: artifacts, INPUTS_CLEANUP: cleanup },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(result.exitCode).toBe(0);
  return { ok: (JSON.parse(result.stdout.toString()) as { ok: unknown }).ok, cwd };
}

describe('loop cleanup node', () => {
  it('deletes every build tree in the artifacts and keeps the evidence', () => {
    const artifacts = trackTempRoot(mkdtempSync(join(tmpdir(), 'loop-cleanup-artifacts-')));
    mkdirSync(join(artifacts, 'appcheck/build/intermediates'), { recursive: true });
    writeFileSync(join(artifacts, 'appcheck/build/intermediates/libreactnative.so'), 'x');
    mkdirSync(join(artifacts, 'appcheck/node_modules/lib/android/build'), { recursive: true });
    writeFileSync(join(artifacts, 'appcheck/app-release.apk'), 'apk');
    writeFileSync(join(artifacts, 'screen.png'), 'png');

    expect(run(artifacts, '').ok).toBe(true);

    expect(existsSync(join(artifacts, 'appcheck/build'))).toBe(false);
    expect(existsSync(join(artifacts, 'appcheck/node_modules/lib/android/build'))).toBe(false);
    expect(existsSync(join(artifacts, 'appcheck/app-release.apk'))).toBe(true);
    expect(existsSync(join(artifacts, 'screen.png'))).toBe(true);
  });

  it("runs the caller's cleanup in the checkout and reports its failure", () => {
    const artifacts = trackTempRoot(mkdtempSync(join(tmpdir(), 'loop-cleanup-artifacts-')));
    const done = run(artifacts, 'touch cleaned');
    expect(done.ok).toBe(true);
    expect(existsSync(join(done.cwd, 'cleaned'))).toBe(true);
    expect(run(artifacts, 'false').ok).toBe(false);
  });
});
