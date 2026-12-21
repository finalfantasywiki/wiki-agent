// Plan one edit per article. A matching parameter in a linked, revision-pinned
// infobox is required for every removal. No arbitrary replacement text.
import { randomUUID } from 'node:crypto';
import { createPatch } from 'diff';
import { ManifestSchema, type Manifest, type ManifestEntry } from '../../shared/plans/manifest.ts';
import type { WikiClient } from '../../shared/wiki/client.ts';
import type { Page } from '../../shared/wiki/read.ts';

type Cleanup = Extract<ManifestEntry, { kind: 'infobox-cleanup' }>;
export type CleanupTarget = Pick<Cleanup, 'template' | 'destinationTemplate' | 'linkParameter' | 'parameters'> & {
  source: Page;
  destination: Page;
};

function infobox(client: WikiClient, text: string, name: string) {
  const boxes = client.Wikitext.parseTemplates(text, { recursive: false }).filter(t => t.name === name);
  const box = boxes[0];
  if (boxes.length !== 1 || !box || text.indexOf(box.wikitext) !== text.lastIndexOf(box.wikitext) ||
      !text.includes(box.wikitext) || new Set(box.parameters.map(p => p.name)).size !== box.parameters.length) {
    throw new Error('Expected a unique infobox with distinct parameters: ' + name);
  }
  const prefix = box.wikitext.slice(0, box.wikitext.indexOf('|'));
  if (prefix + box.parameters.map(p => p.wikitext).join('') + '}}' !== box.wikitext ||
      box.parameters.some(p => typeof p.name !== 'string')) throw new Error('Ambiguous infobox syntax.');
  return { box, prefix };
}

function normalized(value: string) {
  return value.replace(/^\*[ \t]*/gm, '*');
}

export function removeDuplicates(client: WikiClient, entry: Cleanup, source: string, destination: string) {
  const { box, prefix } = infobox(client, source, entry.template);
  const other = infobox(client, destination, entry.destinationTemplate).box;
  const names = new Set(entry.parameters);
  if (entry.title === entry.destination || names.has(entry.linkParameter) || names.size !== entry.parameters.length ||
      box.getValue(entry.linkParameter) !== entry.destination) throw new Error('Invalid destination or parameter list.');
  const rewrites = entry.parameters.map(name => {
    const p = box.getParam(name);
    const copy = other.getValue(name);
    if (!p?.value || !copy || normalized(p.value) !== normalized(copy) ||
        /\[\[\s*#|[{}<>]/.test(p.value)) throw new Error('Missing, different or context-dependent parameter: ' + name);
    return { kind: 'template' as const, from: entry.title, before: p.wikitext, after: '' };
  });
  const remaining = box.parameters.filter(p => !names.has(String(p.name)));
  const replacement = prefix + remaining.map(p => p.wikitext).join('') + '}}';
  const text = source.replace(box.wikitext, () => replacement);
  const checked = infobox(client, text, entry.template).box;
  if (checked.wikitext !== replacement || remaining.some(p => checked.getValue(p.name) !== p.value)) {
    throw new Error('Unexpected change to retained parameters.');
  }
  return { text, rewrites };
}

export function planCleanup(client: WikiClient, wiki: string, targets: readonly CleanupTarget[]): Manifest {
  const entries: Cleanup[] = [];
  const edits = targets.map(({ source, destination, template, destinationTemplate, linkParameter, parameters }, i) => {
    const { title, content, timestamp, revid } = source;
    if (!source.exists || !destination.exists || !content || !destination.content || !timestamp || !revid ||
        !destination.revid || entries.some(e => e.title === title)) throw new Error('Missing or duplicate page: ' + title);
    const entry: Cleanup = {
      id: 'b' + (i + 1), kind: 'infobox-cleanup', title, revid, template, destinationTemplate, linkParameter,
      destination: destination.title, destinationRevision: destination.revid, parameters,
      approved: false, errors: [], warnings: [],
    };
    const change = removeDuplicates(client, entry, content, destination.content);
    entries.push(entry);
    return { title, revid, timestamp, entries: [entry.id], ...change,
      diff: createPatch(title, content + '\n', change.text + '\n', 'revision ' + revid, 'planned') };
  });
  return ManifestSchema.parse({ version: 1, id: randomUUID(), wiki, api: client.options.apiUrl,
    created: new Date().toISOString(), entries, edits, usages: [], leftovers: [] });
}
