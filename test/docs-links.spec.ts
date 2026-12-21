import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * Docs link check.
 *
 * Keeps the documentation navigable: every relative link in README/CONTRIBUTING/SECURITY and under `docs/`
 * must point at a path that exists, and the Decisions section of architecture.md must link the database ADR.
 * External (http/https/mailto) links and in-page anchors are not fetched — this is a link *target* check, not a
 * network check.
 */

const root = process.cwd();
const docsDir = join(root, 'docs');

const LINK = /\]\(([^)\s]+)\)/g;
const EXTERNAL = /^(https?:|mailto:|tel:)/;

function markdownFiles(): string[] {
  const files = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md'].map((f) => join(root, f)).filter((f) => existsSync(f));
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md')) files.push(full);
    }
  };
  walk(docsDir);
  return files;
}

/** Relative link targets in a markdown file, with any `#anchor` stripped. */
function relativeLinks(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const targets: string[] = [];
  for (const match of text.matchAll(LINK)) {
    const raw = match[1]!;
    if (EXTERNAL.test(raw) || raw.startsWith('#')) continue;
    const target = raw.split('#')[0]!;
    if (target) targets.push(target);
  }
  return targets;
}

describe('documentation links', () => {
  it('resolves every relative link in the docs', () => {
    const broken: string[] = [];
    for (const file of markdownFiles()) {
      for (const target of relativeLinks(file)) {
        if (!existsSync(resolve(join(file, '..'), target))) {
          broken.push(`${relative(root, file)} -> ${target}`);
        }
      }
    }
    expect(broken, `broken relative links:\n${broken.join('\n')}`).toEqual([]);
  });

  it('links the PostgreSQL/Prisma decision from architecture.md', () => {
    const architecture = readFileSync(join(docsDir, 'architecture.md'), 'utf8');
    expect(architecture).toContain('decisions/0010-postgres-and-prisma.md');
    expect(existsSync(join(docsDir, 'decisions', '0010-postgres-and-prisma.md'))).toBe(true);
  });
});
