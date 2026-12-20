import { readFileSync } from 'node:fs';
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

  it('declares a 64-hex SHA-256 ARG for every downloaded model or voice file and verifies each with sha256sum -c', () => {
    const content = readFileSync(DOCKERFILE_PATH, 'utf8');
    const stages = parseStages(content);
    const voiceStage = stages.find((stage) => stage.name === 'voice');
    expect(voiceStage).toBeDefined();
    if (voiceStage === undefined) return;

    const voiceArgs = parseArgs(voiceStage.lines);
    const modelUrlArgs = voiceArgs.filter(
      (arg) =>
        arg.name.endsWith('_URL') &&
        (/\.(?:bin|onnx|onnx\.json)$/i.test(arg.value) || /huggingface\.co/i.test(arg.value)),
    );

    expect(modelUrlArgs.length).toBeGreaterThanOrEqual(3);

    const runBlocks = extractRunBlocks(voiceStage.lines);
    const checksumRunBlocks = runBlocks.filter((block) => /\bsha256sum\s+(?:-c|--check)\b/.test(block));
    const violations: string[] = [];

    for (const urlArg of modelUrlArgs) {
      const prefix = urlArg.name.slice(0, -'_URL'.length);
      const pathSegments = urlArg.value.split('/');
      const fileName = pathSegments[pathSegments.length - 1];
      if (fileName === undefined || fileName.length === 0) {
        violations.push(
          `backend/Dockerfile:${urlArg.lineNumber}: ${urlArg.name} does not end with a filename`,
        );
        continue;
      }

      const candidateNames = new Set([
        `${prefix}_SHA256`,
        `${prefix}_CHECKSUM`,
        `${prefix}_SHA256SUM`,
      ]);
      const checksumArg = voiceArgs.find((arg) => candidateNames.has(arg.name));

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

      const argRefPattern = new RegExp(`\\$\\{?${checksumArg.name}\\}?`);
      const verifiedInRun = checksumRunBlocks.some(
        (block) => argRefPattern.test(block) && block.includes(fileName),
      );
      if (!verifiedInRun) {
        violations.push(
          `backend/Dockerfile: ${fileName} is not verified with sha256sum -c using $${checksumArg.name} in the voice stage`,
        );
      }
    }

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
