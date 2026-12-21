import { z } from 'zod';
import type { WikiClient } from '../../shared/wiki/client.ts';

const prefixes = z.array(z.string().regex(/^[a-z0-9]+$/)).min(1);
export const retireRows = z.object({
  kind: z.literal('retireRows'), prefixes,
  fields: z.array(z.object({
    slot: z.number().int().min(1).max(10), title: z.string().min(1),
    value: z.string().regex(/^[^|{}<>\r\n\[\]]+$/), game: z.string().regex(/^[a-zA-Z0-9]+$/),
    revid: z.number().int().positive(),
  })).max(10),
  additions: z.array(z.object({ offset: z.number().int().nonnegative(), text: z.string().min(1).max(5000) })),
});
export const retirePanel = z.object({ kind: z.literal('retirePanel'), prefixes, blocks: z.array(z.string().min(1)).length(1) });
export const retirePanelDoc = z.object({ kind: z.literal('retirePanelDoc'), prefixes, blocks: z.array(z.string().min(1)).length(2) });

function getBox(client: WikiClient, text: string, template: string) {
  const boxes = client.Wikitext.parseTemplates(text, { recursive: false }).filter(t => t.name === template);
  const b = boxes[0];
  if (boxes.length !== 1 || !b || !text.includes(b.wikitext) || text.indexOf(b.wikitext) !== text.lastIndexOf(b.wikitext) ||
      new Set(b.parameters.map(p => p.name)).size !== b.parameters.length || b.parameters.some(p => typeof p.name !== 'string')) {
    throw new Error('Ambiguous infobox for panel retirement.');
  }
  return b;
}

/** Remove only the selected gameplay parameters. Body edits are insertions
 * relative to the end of the original infobox on the reviewed revision. */
export function retireArticle(client: WikiClient, source: string, template: string, op: z.infer<typeof retireRows>) {
  const box = getBox(client, source, template);
  const head = box.wikitext.slice(0, box.wikitext.indexOf('|'));
  if (head + box.parameters.map(p => p.wikitext).join('') + '}}' !== box.wikitext) throw new Error('Lossy template parse.');
  const keys = new Set(op.prefixes.flatMap(p => ['items', 'quests', 'enemies'].map(k => p + ' ' + k)));
  const keep = box.parameters.filter(p => !keys.has(String(p.name)));
  if (keep.length === box.parameters.length) throw new Error('No matching parameters.');
  let next = head + keep.map(p => p.wikitext).join('');
  const slots = new Set<number>();
  for (const f of op.fields) {
    if (f.title !== f.value.split('#')[0] || slots.has(f.slot)) throw new Error('Invalid field mapping.');
    slots.add(f.slot);
    const key = 'field ' + f.slot;
    if (box.getParam(key)) {
      if (box.getValue(key) !== f.value || box.getValue('field game ' + f.slot) !== f.game) throw new Error('Existing field changed.');
    } else {
      if (!op.prefixes.includes(f.game.toLowerCase()) || box.getParam('field game ' + f.slot) || box.getParam('field role ' + f.slot)) {
        throw new Error('Invalid new field.');
      }
      if (!next.endsWith('\n')) next += '\n';
      next += '|' + key + '=' + f.value + '\n|field game ' + f.slot + '=' + f.game + '\n';
    }
  }
  for (let i = 1; i <= 10; i++) {
    if (box.getValue('field ' + i) && !slots.has(i)) throw new Error('Unverified existing link.');
  }
  const start = source.indexOf(box.wikitext);
  let body = source.slice(start + box.wikitext.length);
  let limit = body.length + 1;
  for (const { offset, text } of op.additions.toReversed()) {
    if (offset >= limit || /[{}<>]|\[\[\s*(?:Category|File):|^==[^=].*==$/im.test(text.replace(/^== Gameplay ==$/gm, ''))) {
      throw new Error('Invalid gameplay addition.');
    }
    const heading = body.slice(0, offset).match(/^==[^=].*?==[ \t]*$/gm)?.at(-1);
    if (!/^== *Gameplay *==$/i.test(heading?.trim() ?? '') && !text.startsWith('== Gameplay ==\n')) throw new Error('Outside Gameplay.');
    body = body.slice(0, offset) + text + body.slice(offset);
    limit = offset;
  }
  const result = source.slice(0, start) + next + '}}' + body;
  if (getBox(client, result, template).wikitext !== next + '}}') throw new Error('Unexpected template boundary.');
  return result;
}
