import { retireRows, retireArticle, retirePanel, retirePanelDoc } from './panel.ts';
import { randomUUID } from 'node:crypto';
import { createPatch } from 'diff';
import { z } from 'zod';
import type { WikiClient } from '../../shared/wiki/client.ts';
import type { Page } from '../../shared/wiki/read.ts';
import type { Manifest } from '../../shared/plans/manifest.ts';

const target = z.object({ title: z.string().min(1), revid: z.number().int().positive() });
export const Migration = z.object({
  template: z.string().regex(/^[\w -]+$/),
  prefix: z.string().regex(/^[a-z0-9]+$/),
  game: z.string().regex(/^[a-zA-Z0-9]+$/),
  operation: z.discriminatedUnion('kind', [
    retireRows, retirePanel, retirePanelDoc,
    z.object({
      kind: z.literal('article'),
      fields: z.array(target.extend({
        anchor: z.string().regex(/^[^\n|{}\[\]<>#]+$/).optional(),
        label: z.string().regex(/^[^\n|{}\[\]<>]+$/).optional(),
      })).max(10),
      // A reviewed prose addition may follow one unique existing sentence.
      prose: z.object({ after: z.string().min(12), sentence: z.string().min(1).max(500).regex(/^[^\n\r{}<>]+$/) }).optional(),
      localSection: z.string().min(1).optional(),
    }),
    z.object({ kind: z.literal('section'), panel: z.string().regex(/^[\w -]+$/) }),
    z.object({ kind: z.literal('documentation') }),
  ]),
});
type Spec = z.infer<typeof Migration>;

export function migrate(client: WikiClient, title: string, source: string, spec: Spec) {
  const { template, prefix, game, operation: op } = spec;
  if (game.toLowerCase() !== prefix) throw new Error('Game and prefix differ.');
  const rewrites: Manifest['edits'][number]['rewrites'] = [];
  let text = source;
  function replace(before: string, after: string) {
    if (!before || text.indexOf(before) < 0 || text.indexOf(before) !== text.lastIndexOf(before)) throw new Error('Expected a unique migration anchor.');
    text = text.replace(before, () => after);
    rewrites.push({ kind: 'template', from: title, before, after });
  }
  if (op.kind === 'retireRows') {
    text = retireArticle(client, source, template, op);
    rewrites.push({ kind: 'template', from: title, before: op.prefixes.join(', '), after: '' });
  } else if (op.kind === 'retirePanel') {
    const block = op.blocks[0]!;
    const expected = op.prefixes.flatMap(p => ['items','enemies','quests'].map(k => p + ' ' + k)).sort();
    const actual = [...block.matchAll(/source="([^"]+)"/g)].map(m => m[1]!).sort();
    if (title !== 'Template:' + template || !block.trim().startsWith('<panel name="' + game + '">') ||
        !block.trim().endsWith('</panel>') || block.split('</panel>').length !== 2 || expected.join('|') !== actual.join('|')) {
      throw new Error('Unexpected panel contents.');
    }
    replace(block, '');
  } else if (op.kind === 'retirePanelDoc') {
    const [usage, list] = op.blocks;
    if (title !== 'Template:' + template + '/doc' || !usage || !list || !usage.startsWith('<!--' + game + ' ') ||
        !usage.replace(/^<!--[\s\S]*?-->/, '').trim().split('\n').every(line =>
          op.prefixes.some(p => ['items','enemies','quests'].some(k => line === '|' + p + ' ' + k + '='))) ||
        !list.startsWith('*') || !list.trim().split('\n').slice(1).every(line => op.prefixes.some(p => line.startsWith('**<code>' + p + '</code>')))) {
      throw new Error('Unexpected panel documentation.');
    }
    replace(usage, '');
    replace(list, '');
  } else if (op.kind === 'article') {
    const boxes = client.Wikitext.parseTemplates(source, { recursive: false }).filter(b => b.name === template);
    const b = boxes[0];
    if (!b || boxes.length !== 1 || new Set(b.parameters.map(p => p.name)).size !== b.parameters.length ||
        b.parameters.some(p => typeof p.name !== 'string')) throw new Error('Ambiguous infobox.');
    const head = b.wikitext.slice(0, b.wikitext.indexOf('|'));
    const lines = b.parameters.map(p => p.wikitext);
    if (head + lines.join('') + '}}' !== b.wikitext) throw new Error('Cannot round-trip infobox.');
    const remove = new Set(['items', 'enemies', 'quests'].map(k => prefix + ' ' + k));
    const kept = b.parameters.filter(p => !remove.has(String(p.name)));
    if (kept.length === lines.length || b.parameters.some(p => remove.has(String(p.name)) && /[{}<>]/.test(p.value))) {
      throw new Error('Missing or complex gameplay fields.');
    }
    let next = head + kept.map(p => p.wikitext).join('');
    const values = new Map(kept.map(p => [p.name, p.value]));
    for (const field of op.fields) {
      if (/[\n\r#|{}\[\]<>]/.test(field.title)) throw new Error('Invalid field title.');
      const name = field.title + (field.anchor ? '#' + field.anchor : '');
      if ([...values].some(([key, value]) => /^field \d+$/.test(String(key)) && value === name)) continue;
      let i = 1;
      while (values.has('field ' + i)) i++;
      if (i > 10 || values.has('field game ' + i) || values.has('field role ' + i)) throw new Error('No available field slot.');
      if (!next.endsWith('\n')) next += '\n';
      next += '|field ' + i + '=' + name + '\n|field game ' + i + '=' + game + '\n';
      if (field.label) next += '|field role ' + i + '=' + field.label + '\n';
      values.set('field ' + i, name);
      values.set('field game ' + i, game);
    }
    const links = Array.from({ length: 10 }, (_, i) => i + 1).filter(i => values.get('field game ' + i) === game);
    if (links.length !== op.fields.length || links.some(i => !op.fields.some(f =>
        values.get('field ' + i) === f.title + (f.anchor ? '#' + f.anchor : '')))) throw new Error('Field coverage mismatch.');
    if (!links.length && (!op.localSection || !source.slice(source.indexOf(b.wikitext) + b.wikitext.length).includes(op.localSection))) {
      throw new Error('Missing local coverage.');
    }
    replace(b.wikitext, next + '}}');
    if (op.prose) {
      if (text.indexOf(op.prose.after) < text.indexOf(next) + next.length) throw new Error('Expected prose in article body.');
      replace(op.prose.after, op.prose.after + ' ' + op.prose.sentence);
    }
  } else if (op.kind === 'section') {
    if (title !== 'Template:' + template) throw new Error('Wrong template.');
    const panel = source.split('<panel name="' + op.panel + '">');
    if (panel.length !== 2) throw new Error('Missing or ambiguous panel.');
    const sections = panel[1]!.split('</panel>')[0]!.match(/^[ \t]*<section>[\s\S]*?<\/section>\n?/gm) ?? [];
    const found = sections.filter(s => s.includes('<group name="' + game + '">'));
    const section = found[0];
    if (found.length !== 1 || !section || sections.length < 2 ||
        [...section.matchAll(/source="([^"]+)"/g)].map(m => m[1]).join('|') !== ['items','enemies','quests'].map(k => prefix + ' ' + k).join('|')) {
      throw new Error('Unexpected section structure.');
    }
    replace(section, '');
  } else {
    if (title !== 'Template:' + template + '/doc') throw new Error('Wrong documentation.');
    for (const k of ['items', 'enemies', 'quests']) replace('|' + prefix + ' ' + k + '=\n', '');
    const line = source.split('\n').find(s => s.startsWith('**<code>' + prefix + '</code>'));
    if (!line) throw new Error('Missing documentation line.');
    replace(line + '\n', '');
  }
  return { text, rewrites };
}

export function planMigration(client: WikiClient, wiki: string, inputs: { page: Page; spec: Spec }[]): Manifest {
  if (!client.options.apiUrl) throw new Error("Missing API URL.");
  const entries: Manifest['entries'] = [];
  const edits = inputs.map(({ page, spec }, i) => {
    const { title, revid, timestamp, content } = page;
    if (!page.exists || !revid || !timestamp || !content) throw new Error('Missing page: ' + title);
    const migration = Migration.parse(spec);
    const change = migrate(client, title, content, migration);
    const id = 'm' + (i + 1);
    entries.push({ kind: 'infobox-migration', title, revid, id, migration, approved: false, errors: [], warnings: [] });
    return { title, revid, timestamp, entries: [id], ...change,
      diff: createPatch(title, content + '\n', change.text + '\n', 'revision ' + revid, 'planned') };
  });
  return { version: 1, id: randomUUID(), wiki, api: client.options.apiUrl, created: new Date().toISOString(),
    entries, edits, usages: [], leftovers: [] };
}
