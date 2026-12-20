import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_NODE_MAJOR = '24';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.artifacts',
  'dist-release',
  'release',
  'coverage',
]);

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      results.push(...walkFiles(join(dir, entry.name)));
    } else if (entry.isFile()) {
      results.push(join(dir, entry.name));
    }
  }
  return results;
}

function isDockerfile(filePath: string): boolean {
  const name = basename(filePath);
  return /^Dockerfile(\..+)?$/i.test(name) || /\.dockerfile$/i.test(name);
}

function isWorkflowFile(relPath: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPath);
}

function isScriptOrCodeFile(filePath: string): boolean {
  return /\.(?:[cm]?[jt]s|sh|bash)$/i.test(filePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findLineNumber(lines: string[], pattern: RegExp): number {
  const idx = lines.findIndex((line) => pattern.test(line));
  return idx === -1 ? 1 : idx + 1;
}

describe('Node 24 LTS version alignment', () => {
  it('names Node 24 across every Dockerfile, CI workflow, package.json, and esbuild node target', () => {
    const allFiles = walkFiles(REPO_ROOT).sort();
    const violations: string[] = [];

    let dockerNodeFromCount = 0;
    let workflowNodeCount = 0;
    let enginesNodeCount = 0;
    let typesNodeCount = 0;
    let esbuildTargetCount = 0;

    for (const absPath of allFiles) {
      const relPath = relative(REPO_ROOT, absPath).split('\\').join('/');
      const name = basename(absPath);

      if (isDockerfile(absPath)) {
        const lines = readFileSync(absPath, 'utf8').split('\n');
        lines.forEach((line, index) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('#')) return;
          const match = /^FROM\s+(?:--platform=\S+\s+)?(?:docker\.io\/(?:library\/)?)?node:([^\s]+)/i.exec(trimmed);
          if (match === null) return;
          dockerNodeFromCount += 1;
          const tag = match[1] ?? '';
          const majorMatch = /^(\d+)(?:\.|-|$)/.exec(tag);
          if (majorMatch === null || majorMatch[1] !== EXPECTED_NODE_MAJOR) {
            violations.push(`${relPath}:${index + 1}: ${trimmed}`);
          }
        });
        continue;
      }

      if (isWorkflowFile(relPath)) {
        const lines = readFileSync(absPath, 'utf8').split('\n');
        lines.forEach((line, index) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('#')) return;
          const match = /^node-version:\s*['"]?([^'"\s#]+)/.exec(trimmed);
          if (match === null) return;
          workflowNodeCount += 1;
          const version = match[1] ?? '';
          const majorMatch = /^(\d+)(?:\.|$)/.exec(version);
          if (majorMatch === null || majorMatch[1] !== EXPECTED_NODE_MAJOR) {
            violations.push(`${relPath}:${index + 1}: ${trimmed}`);
          }
        });
        continue;
      }

      if (name === 'package.json') {
        const raw = readFileSync(absPath, 'utf8');
        const lines = raw.split('\n');
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) continue;

        const engines = parsed['engines'];
        if (isRecord(engines) && typeof engines['node'] === 'string') {
          enginesNodeCount += 1;
          const range = engines['node'];
          if (!/^>=24(?:\.\d+)*$/.test(range)) {
            const lineNum = findLineNumber(lines, /"node"\s*:/);
            violations.push(`${relPath}:${lineNum}: ${(lines[lineNum - 1] ?? '').trim()}`);
          }
        }

        for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const deps = parsed[section];
          if (!isRecord(deps)) continue;
          const spec = deps['@types/node'];
          if (typeof spec !== 'string') continue;
          typesNodeCount += 1;
          if (!/^[\^~]?24(?:\.\d+)*$/.test(spec)) {
            const lineNum = findLineNumber(lines, /"@types\/node"\s*:/);
            violations.push(`${relPath}:${lineNum}: ${(lines[lineNum - 1] ?? '').trim()}`);
          }
        }
        continue;
      }

      if (name === '.nvmrc' || name === '.node-version') {
        const raw = readFileSync(absPath, 'utf8').trim();
        const majorMatch = /^v?(\d+)(?:\.|$)/.exec(raw);
        if (majorMatch === null || majorMatch[1] !== EXPECTED_NODE_MAJOR) {
          violations.push(`${relPath}:1: ${raw}`);
        }
        continue;
      }

      if (isScriptOrCodeFile(absPath) && relPath !== 'backend/src/tests/nodeVersion.test.ts') {
        const lines = readFileSync(absPath, 'utf8').split('\n');
        lines.forEach((line, index) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) return;
          const re = /--target=node(\d+)/g;
          let match: RegExpExecArray | null;
          while ((match = re.exec(line)) !== null) {
            esbuildTargetCount += 1;
            if (match[1] !== EXPECTED_NODE_MAJOR) {
              violations.push(`${relPath}:${index + 1}: ${trimmed}`);
            }
          }
        });
      }
    }

    expect(dockerNodeFromCount).toBeGreaterThanOrEqual(7);
    expect(workflowNodeCount).toBeGreaterThanOrEqual(1);
    expect(enginesNodeCount).toBeGreaterThanOrEqual(1);
    expect(typesNodeCount).toBeGreaterThanOrEqual(6);
    expect(esbuildTargetCount).toBeGreaterThanOrEqual(1);

    expect(violations).toEqual([]);
  });

  it('does not use APIs removed in Node 23/24 or RSA key sizes rejected by OpenSSL 3.5', () => {
    const allFiles = walkFiles(REPO_ROOT).sort();
    const checks: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
      { label: 'legacy url.parse (DEP0169)', pattern: /\burl\.parse\s*\(/ },
      { label: 'fs.rmdir recursive (removed in Node 24)', pattern: /\brmdir(?:Sync)?\s*\([^)]*recursive\s*:\s*true/ },
      {
        label: 'removed util.is* / util.log (removed in Node 23/24)',
        pattern:
          /\butil\.(?:isArray|isBoolean|isBuffer|isDate|isError|isFunction|isNull|isNullOrUndefined|isNumber|isObject|isPrimitive|isRegExp|isString|isSymbol|isUndefined|log)\s*\(/,
      },
      { label: 'tls.createSecurePair (removed in Node 24)', pattern: /\btls\.createSecurePair\s*\(/ },
      { label: 'SlowBuffer (removed in Node 24)', pattern: /\bSlowBuffer\b/ },
      { label: 'RSA modulusLength < 2048 (rejected by OpenSSL 3.5)', pattern: /\bmodulusLength\s*:\s*(?:512|1024)\b/ },
    ];

    const findings: string[] = [];
    let scannedCount = 0;

    for (const absPath of allFiles) {
      const relPath = relative(REPO_ROOT, absPath).split('\\').join('/');
      if (!/\.(?:[cm]?[jt]sx?)$/i.test(absPath)) continue;
      if (relPath === 'backend/src/tests/nodeVersion.test.ts') continue;

      scannedCount += 1;
      const lines = readFileSync(absPath, 'utf8').split('\n');
      lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
        for (const check of checks) {
          if (check.pattern.test(line)) {
            findings.push(`${relPath}:${index + 1} [${check.label}]: ${trimmed}`);
          }
        }
      });
    }

    expect(scannedCount).toBeGreaterThan(50);
    expect(findings).toEqual([]);
  });
});
