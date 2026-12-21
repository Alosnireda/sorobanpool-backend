import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOTIFICATION_CATEGORIES, TEMPLATE_REGISTRY, templateNames, type TemplateName } from './templates.js';

/**
 * Keeps `docs/notification-delivery-guards.md` honest: the category table and the per-template critical /
 * quiet-hours flags must match `TEMPLATE_REGISTRY`. Adding or regrouping a template without updating the doc
 * fails here.
 */

const doc = readFileSync(join(process.cwd(), 'docs', 'notification-delivery-guards.md'), 'utf8');

/** Cells of every markdown table row, with backticks/bold stripped. */
function tableRows(text: string): string[][] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.replace(/`/g, '').replace(/\*\*/g, '').trim()));
}

const rows = tableRows(doc);
const templateRows = rows.filter((r) => (templateNames as string[]).includes(r[0] ?? ''));
const categoryRows = rows.filter((r) => (NOTIFICATION_CATEGORIES as readonly string[]).includes(r[0] ?? ''));

/** Maps the doc's yes/no column to a boolean. */
function yesNo(value: string | undefined): boolean {
  if (value === 'yes') return true;
  if (value === 'no') return false;
  throw new Error(`expected "yes" or "no", got "${value}"`);
}

describe('notification delivery guards doc', () => {
  it('has a template row for every registered template', () => {
    expect(templateRows.map((r) => r[0]).sort()).toEqual([...templateNames].sort());
  });

  it('matches the template registry for category, critical and quiet hours', () => {
    for (const [name, category, critical, quiet] of templateRows) {
      const meta = TEMPLATE_REGISTRY[name as TemplateName];
      expect(meta, `registry entry for ${name}`).toBeDefined();
      expect(
        { category: meta.category, critical: meta.critical, quietHoursExempt: meta.quietHoursExempt },
        `doc row for ${name}`,
      ).toEqual({ category, critical: yesNo(critical), quietHoursExempt: yesNo(quiet) });
    }
  });

  it('lists every category exactly once', () => {
    expect(categoryRows.map((r) => r[0]).sort()).toEqual([...NOTIFICATION_CATEGORIES].sort());
  });

  it('has a complete, well-formed registry', () => {
    expect(Object.keys(TEMPLATE_REGISTRY).sort()).toEqual([...templateNames].sort());
    for (const name of templateNames) {
      expect(NOTIFICATION_CATEGORIES as readonly string[]).toContain(TEMPLATE_REGISTRY[name].category);
    }
  });
});
