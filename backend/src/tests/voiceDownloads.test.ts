import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DOCKERFILE_PATH = resolve(REPO_ROOT, 'backend/Dockerfile');

interface IndexedLine {
  readonly lineNumber: number;
  readonly text: string;
}

interface Stage {
  readonly name: string;
  readonly lines: readonly IndexedLine[];
}

interface ArgDecl {
  readonly name: string;
  readonly value: string;
  readonly lineNumber: number;
}

function stripQuotes(raw: string): string {
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function parseStages(content: string): Stage[] {
  const stages: Stage[] = [];
  let current: { readonly name: string; readonly lines: IndexedLine[] } | null = null;

  const rawLines = content.split('\n');
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineText = rawLines[i];
    if (lineText === undefined) continue;
    const lineNumber = i + 1;
    const trimmed = lineText.trim();

    if (!trimmed.startsWith('#')) {
      const fromMatch = /^FROM\s+.+\s+AS\s+([A-Za-z0-9._-]+)\s*$/i.exec(trimmed);
      if (fromMatch !== null && fromMatch[1] !== undefined) {
        current = { name: fromMatch[1].toLowerCase(), lines: [{ lineNumber, text: lineText }] };
        stages.push(current);
        continue;
      }
    }

    if (current !== null) {
      current.lines.push({ lineNumber, text: lineText });
    }
  }

  return stages;
}

function parseArgs(lines: readonly IndexedLine[]): ArgDecl[] {
  const args: ArgDecl[] = [];
  for (const line of lines) {
    const trimmed = line.text.trim();
    if (trimmed.startsWith('#')) continue;
    const match = /^ARG\s+([A-Z0-9_]+)=(.+)$/.exec(trimmed);
    if (match === null) continue;
    const name = match[1];
    const value = match[2];
    if (name === undefined || value === undefined) continue;
    args.push({ name, value: stripQuotes(value.trim()), lineNumber: line.lineNumber });
  }
  return args;
}

function extractRunBlocks(lines: readonly IndexedLine[]): string[] {
  const blocks: string[] = [];
  let inRun = false;
  let current: string[] = [];

  for (const line of lines) {
    const trimmed = line.text.trim();
    if (!inRun) {
      if (trimmed.startsWith('#')) continue;
      if (/^RUN\s+/i.test(trimmed)) {
        inRun = true;
        current = [trimmed];
        if (!trimmed.endsWith('\\')) {
          blocks.push(current.join('\n'));
          inRun = false;
          current = [];
        }
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      continue;
    }

    current.push(trimmed);
    if (!trimmed.endsWith('\\')) {
      blocks.push(current.join('\n'));
      inRun = false;
      current = [];
    }
  }

  if (inRun && current.length > 0) {
    blocks.push(current.join('\n'));
  }

  return blocks;
}

function voiceRun(content: string, name: string): string {
  const stage = parseStages(content).find((entry) => entry.name === name);
  if (!stage) throw new Error(`Missing stage ${name}`);
  const runs = extractRunBlocks(stage.lines).filter((block) => block.includes('$INSTALL_VOICE'));
  const [run] = runs;
  if (!run || runs.length !== 1) throw new Error(`Expected one INSTALL_VOICE step in ${name}`);
  return run.replace(/^RUN\s+/, '').replace(/\\\n/g, '');
}

function checksumViolations(content: string): string[] {
  const stages = parseStages(content);
  const voiceStage = stages.find((stage) => stage.name === 'voice');
  if (!voiceStage) return ['Missing voice stage'];
  const voiceArgs = parseArgs(voiceStage.lines);
  const commands = voiceRun(content, 'voice').split(/\s*;\s*/);
  const violations: string[] = [];
  const commit = voiceArgs.find((arg) => arg.name === 'WHISPER_CPP_COMMIT');
  const clone = commands.findIndex((command) => command.startsWith('git clone '));
  if (!commit || !/^[a-f0-9]{40}$/.test(commit.value) || clone < 0 ||
      commands[clone + 1] !== 'head=$(git -C /build/whisper rev-parse HEAD)' ||
      commands[clone + 2] !== 'if [ "$head" != "$WHISPER_CPP_COMMIT" ]' ||
      !commands[clone + 3]?.startsWith('then printf ') ||
      commands[clone + 4] !== 'exit 1' || commands[clone + 5] !== 'fi') {
    violations.push('Verify whisper.cpp HEAD immediately after cloning');
  }
  const files = new Map([
    ['PIPER_RELEASE', '/build/piper.tar.gz'],
    ['WHISPER_MODEL', '/voice/models/ggml-base.en.bin'],
    ['PIPER_VOICE', '/voice/piper-voices/en_US-amy-medium.onnx'],
    ['PIPER_VOICE_CONFIG', '/voice/piper-voices/en_US-amy-medium.onnx.json'],
  ]);
  for (const arg of voiceArgs) {
    if (arg.name.endsWith('_URL') && /huggingface\.co|\.(?:bin|onnx|onnx\.json)$/i.test(arg.value)
        && !files.has(arg.name.slice(0, -4))) {
      violations.push(`Missing verification rule for ${arg.name}`);
    }
  }
  for (const [prefix, fileName] of files) {
    const urlArg = voiceArgs.find((arg) => arg.name === `${prefix}_URL`);
    const suffix = prefix === 'PIPER_RELEASE' ? '/piper_linux_x86_64.tar.gz' : fileName.slice(fileName.lastIndexOf('/'));
    if (!urlArg || !urlArg.value.endsWith(suffix)) {
      violations.push(`Expected ${prefix}_URL for ${fileName}`);
      continue;
    }
    const checksumArg = voiceArgs.find((arg) => arg.name === `${prefix}_SHA256`);
    if (checksumArg === undefined) {
      violations.push(
        `backend/Dockerfile:${urlArg.lineNumber}: ${urlArg.name} (${fileName}) has no matching checksum ARG (expected ${prefix}_SHA256 beside it)`,
      );
      continue;
    }

    if (!/^[0-9a-f]{64}$/.test(checksumArg.value)) {
      violations.push(
        `backend/Dockerfile:${checksumArg.lineNumber}: ${checksumArg.name}="${checksumArg.value}" must be a 64-character lowercase hex SHA-256 digest`,
      );
    }

    if (Math.abs(checksumArg.lineNumber - urlArg.lineNumber) > 2) {
      violations.push(
        `backend/Dockerfile:${checksumArg.lineNumber}: ${checksumArg.name} must be declared beside ${urlArg.name} (line ${urlArg.lineNumber})`,
      );
    }

    const download = commands.indexOf(`wget -qO ${fileName} "$${urlArg.name}"`);
    const check = `printf '%s  %s\\n' "$${checksumArg.name}" ${fileName} | sha256sum -c -`;
    const next = commands[download + 1];
    if (prefix === 'PIPER_RELEASE' &&
        commands.findIndex((command) => command.startsWith('tar ')) !== download + 2) {
      violations.push('Verify Piper before extraction');
    }
    if (download < 0 || next !== check) {
      violations.push(
        `backend/Dockerfile: ${fileName} is not verified with sha256sum -c using ${checksumArg.name} in the voice stage`,
      );
    }
  }

  return violations;
}

function transcriptViolations(content: string): string[] {
  const run = voiceRun(content, 'runtime');
  const output = '/tmp/voice-smoke-out';
  const whisper = run.indexOf('/opt/voice/bin/whisper-cli ');
  const flags = run.indexOf(`-otxt -of ${output} `, whisper);
  const guard = `if ! grep -qi 'kitchen' ${output}.txt || ! grep -qi 'table' ${output}.txt; then `;
  const start = run.indexOf(guard, flags);
  const end = run.indexOf('fi;', start);
  if (whisper < 0 || flags < 0 || start < 0 || end < 0 ||
      !/;\s*exit 1;\s*$/.test(run.slice(start, end))) {
    return ['Whisper must fail the build if its transcript lacks kitchen or table'];
  }
  return [];
}

const dockerfile = readFileSync(DOCKERFILE_PATH, 'utf8');

describe.each(['voice', 'runtime'])('%s INSTALL_VOICE', (stage) => {
  it.each(['ture', '', 'false'])('handles "%s"', (value) => {
    const result = spawnSync('sh', ['-c', voiceRun(dockerfile, stage)], {
      env: { INSTALL_VOICE: value }, encoding: 'utf8',
    });
    if (result.error) throw result.error;
    expect(result.status).not.toBeNull();
    if (value === 'false') {
      expect(result.status).toBe(0);
    } else {
      expect(result.status).not.toBe(0);
      const message = result.stdout + result.stderr;
      expect(message).toContain(`INSTALL_VOICE='${value}'`);
      expect(message).toContain('true');
      expect(message).toContain('false');
    }
  });
});

describe('voice verification', () => {
  it('stops on a failed checksum even with another command after the branch', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'stewra-voice-'));
    try {
      const program = (name: string, body: string) => {
        writeFileSync(resolve(root, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
      };
      for (const name of ['apt-get', 'cmake', 'cp', 'wget', 'tar', 'rm', 'mkdir']) {
        program(name, 'exit 0');
      }
      program('git', 'if [ "$3" = rev-parse ]; then echo "$WHISPER_CPP_COMMIT"; fi');
      program('nproc', 'echo 1');
      program('sha256sum', 'echo checksum-failed >&2; exit 42');
      const run = voiceRun(dockerfile, 'voice');
      const result = spawnSync('/bin/sh', ['-c', run + '\necho REACHED'], {
        cwd: root, encoding: 'utf8',
        env: { PATH: root, INSTALL_VOICE: 'true', WHISPER_CPP_COMMIT: '8a9ad7844d6e2a10cddf4b92de4089d7ac2b14a9' },
      });
      if (result.error) throw result.error;
      expect(result.stderr.trim()).toBe('checksum-failed');
      expect(result.status).toBe(42);
      expect(result.stdout).not.toContain('REACHED');
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('checks each download and the runtime transcript', () => {
    expect(checksumViolations(dockerfile)).toEqual([]);
    expect(transcriptViolations(dockerfile)).toEqual([]);
  });

  it.each([
    ['swapped checksums', dockerfile.replace(/\$(WHISPER_MODEL|PIPER_VOICE)_SHA256/g,
      (_, name: string) => name === 'WHISPER_MODEL' ? '$PIPER_VOICE_SHA256' : '$WHISPER_MODEL_SHA256')],
    ['missing checksum check', dockerfile.replace('| sha256sum -c -', '')],
    ['missing archive digest', dockerfile.replace(/^ARG PIPER_RELEASE_SHA256=.*$/m, '')],
    ['late archive check', dockerfile.replace(/( +printf .*PIPER_RELEASE_SHA256.*\n)( +tar .*\n)/, '$2$1')],
    ['missing commit pin', dockerfile.replace(/^ARG WHISPER_CPP_COMMIT=.*$/m, '')],
    ['wrong revision', dockerfile.replace('rev-parse HEAD', 'rev-parse HEAD~1')],
    ['ignored mismatch', dockerfile.replace('exit 1; \\', 'exit 0; \\')],
  ])('detects %s', (_, changed) => {
    expect(changed).not.toBe(dockerfile);
    expect(checksumViolations(changed)).not.toEqual([]);
  });

  it.each([
    ['missing transcript block', dockerfile.replace(/if ! grep -qi 'kitchen'[\s\S]*?fi;/, '')],
    ['missing table', dockerfile.replace(" || ! grep -qi 'table' /tmp/voice-smoke-out.txt", '')],
    ['missing kitchen', dockerfile.replace("! grep -qi 'kitchen' /tmp/voice-smoke-out.txt || ", '')],
    ['missing failure exit', dockerfile.replace(/(if ! grep -qi 'kitchen'[\s\S]*?)exit 1;/, '$1')],
  ])('detects %s', (_, changed) => {
    expect(changed).not.toBe(dockerfile);
    expect(transcriptViolations(changed)).not.toEqual([]);
  });
});

describe('backend/Dockerfile voice downloads and runtime smoke check', () => {
  it('pins every huggingface.co URL to a full 40-hex commit SHA under /resolve/<sha>/', () => {
    const content = readFileSync(DOCKERFILE_PATH, 'utf8');
    const lines = content.split('\n');
    const hfUrlPattern = /https?:\/\/(?:[^\s"'`]*\.)?huggingface\.co\/[^\s"'`\\]+/gi;

    const hfUrls: Array<{ readonly lineNumber: number; readonly url: string }> = [];
    const violations: string[] = [];

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('#')) return;

      let match: RegExpExecArray | null;
      while ((match = hfUrlPattern.exec(line)) !== null) {
        const url = match[0];
        const lineNumber = index + 1;
        hfUrls.push({ lineNumber, url });
        if (!/\/resolve\/[0-9a-f]{40}\//.test(url)) {
          violations.push(
            `backend/Dockerfile:${lineNumber}: ${url} must pin a full 40-hex commit SHA (/resolve/<40-hex>/), not a moving branch or tag`,
          );
        }
      }
    });

    expect(hfUrls.length).toBeGreaterThanOrEqual(3);
    expect(violations).toEqual([]);
  });

  it('runs both piper and whisper-cli in the runtime stage after COPY --from=voice /voice /opt/voice', () => {
    const content = readFileSync(DOCKERFILE_PATH, 'utf8');
    const stages = parseStages(content);
    const runtimeStage = stages.find((stage) => stage.name === 'runtime');
    expect(runtimeStage).toBeDefined();
    if (runtimeStage === undefined) return;

    const violations: string[] = [];

    const runtimeArgs = parseArgs(runtimeStage.lines);
    const installVoiceArg = runtimeArgs.find((arg) => arg.name === 'INSTALL_VOICE');
    if (installVoiceArg === undefined || installVoiceArg.value !== 'true') {
      violations.push(
        'backend/Dockerfile: runtime stage must declare ARG INSTALL_VOICE=true so INSTALL_VOICE=false can skip the voice smoke check',
      );
    }

    const copyIndex = runtimeStage.lines.findIndex((line) => {
      const trimmed = line.text.trim();
      return !trimmed.startsWith('#') && /^COPY\s+--from=voice\s+\/voice\s+\/opt\/voice\b/.test(trimmed);
    });

    if (copyIndex === -1) {
      violations.push(
        'backend/Dockerfile: runtime stage is missing COPY --from=voice /voice /opt/voice',
      );
    } else {
      const linesAfterCopy = runtimeStage.lines.slice(copyIndex + 1);
      const runBlocksAfterCopy = extractRunBlocks(linesAfterCopy);
      const combinedAfterCopy = runBlocksAfterCopy.join('\n');

      if (!/\/opt\/voice\/piper\/piper\b/.test(combinedAfterCopy)) {
        violations.push(
          'backend/Dockerfile: runtime stage has no RUN step invoking /opt/voice/piper/piper after COPY --from=voice /voice /opt/voice',
        );
      }

      if (!/\/opt\/voice\/bin\/whisper-cli\b/.test(combinedAfterCopy)) {
        violations.push(
          'backend/Dockerfile: runtime stage has no RUN step invoking /opt/voice/bin/whisper-cli after COPY --from=voice /voice /opt/voice',
        );
      }

      if (!/\$\{?INSTALL_VOICE\}?/.test(combinedAfterCopy)) {
        violations.push(
          'backend/Dockerfile: runtime stage voice smoke check after COPY --from=voice /voice /opt/voice must guard on $INSTALL_VOICE',
        );
      }
    }

    expect(violations).toEqual([]);
  });
});
