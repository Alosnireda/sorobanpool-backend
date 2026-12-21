import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ArtifactsHashInfo {
  hash: string;
  contractsRef: string | null;
  warning?: string;
}

let cachedInfo: ArtifactsHashInfo | null = null;

export function readContractsRef(rootDir: string = process.cwd()): string | null {
  const refPath = path.join(rootDir, 'contracts.ref');
  if (!fs.existsSync(refPath)) return null;
  const lines = fs
    .readFileSync(refPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return lines[0] ?? null;
}

export function computeArtifactsHash(
  artifactsDir: string = path.join(process.cwd(), 'src/chain/artifacts'),
  expectedRef?: string | null,
  rootDir: string = process.cwd(),
): ArtifactsHashInfo {
  const hasher = createHash('sha256');
  if (fs.existsSync(artifactsDir)) {
    const files = fs.readdirSync(artifactsDir).sort();
    for (const file of files) {
      const fullPath = path.join(artifactsDir, file);
      if (fs.statSync(fullPath).isFile()) {
        hasher.update(file);
        hasher.update(fs.readFileSync(fullPath));
      }
    }
  }
  const hash = hasher.digest('hex');
  const contractsRef = readContractsRef(rootDir);
  const warning =
    !contractsRef || (expectedRef && contractsRef !== expectedRef)
      ? `contracts.ref mismatch (found=${contractsRef ?? 'none'}, expected=${expectedRef ?? 'present'})`
      : undefined;

  return { hash, contractsRef, ...(warning ? { warning } : {}) };
}

export function getCachedArtifactsHash(): ArtifactsHashInfo {
  if (!cachedInfo) {
    cachedInfo = computeArtifactsHash();
  }
  return cachedInfo;
}
