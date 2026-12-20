import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { requireNode24 } from '../../scripts/require-node24.mjs';

const scripts = new URL('../../scripts/', import.meta.url);

it('rejects an incompatible runtime before creating build output', () => {
  const root = mkdtempSync(fileURLToPath(new URL('../.package-test-', scripts)));
  try {
    cpSync(scripts, join(root, 'scripts'), { recursive: true });
    const preload = "Object.defineProperty(process.versions, 'node', { value: '22.19.0' })";
    const result = spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(preload), 'scripts/package-binary.mjs',
    ], { cwd: root, encoding: 'utf8' });
    if (result.error) throw result.error;
    expect(result.status).toBeGreaterThan(0);
    expect(result.stderr).toContain('Runner packaging requires Node 24, found 22.19.0');
    expect(existsSync(join(root, 'build'))).toBe(false);
  } finally {
    rmSync(root, { recursive: true });
  }
});

it.each(['24.0.0', '24.24.0'])('accepts Node %s', (version) => {
  expect(() => requireNode24(version)).not.toThrow();
});

it.each(['22.19.0', '23.0.0', '25.0.0', 'nonsense', '24.x.y'])('rejects %s', (version) => {
  expect(() => requireNode24(version)).toThrow(`Runner packaging requires Node 24, found ${version}`);
});
