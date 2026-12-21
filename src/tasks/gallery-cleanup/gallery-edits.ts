// The wikitext edits the gallery cleanup makes besides deleting pages: tagging
// a kept file's description page with the character's image category, and
// removing an empty ==Gallery== section whose only content is a pointer to that
// image category. Tags and sections in comments, <nowiki>, <pre> and the like
// don't count.
//
// The client must have loaded the wiki's namespaces first:
//   await client.getSiteInfo();

import type { WikiClient } from '../../shared/wiki/client.ts';
import { mask, tryTitle, unmask, type Rewrite } from '../../shared/wikitext/references.ts';

const CATEGORY_NS = 14;

/**
 * `text` tagged with `category`, after its last category tag (or at the end).
 * Unchanged if it's tagged already, in any spelling.
 */
export function addCategory(client: WikiClient, text: string, category: string): string {
  const target = new client.Title(category, CATEGORY_NS);
  const { masked } = mask(text);
  const wikitext = new client.Wikitext(masked);
  wikitext.parseLinks();
  if (wikitext.categories.some((tag) => tag.target.toText() === target.toText())) return text;

  const tag = `[[${target.toText()}]]`;
  const lines = text.split('\n');
  const maskedLines = masked.split('\n');
  // Masking keeps line breaks outside masked regions, so lines line up until the first one spanning lines.
  const last = maskedLines.length === lines.length ? maskedLines.findLastIndex((line) => /\[\[\s*Category\s*:/i.test(line)) : -1;
  if (last !== -1) return [...lines.slice(0, last + 1), tag, ...lines.slice(last + 1)].join('\n');
  const body = text.trimEnd();
  return body === '' ? tag : `${body}\n\n${tag}`;
}

export interface RemoveGallerySectionOptions {
  /** Pointer template names, e.g. `['main', 'see also', 'see']`. */
  readonly pointers: readonly string[];
  /** What the rewrite is attributed to (defaults to `category`). */
  readonly from?: string;
}

/**
 * Removes any level-2 `==Gallery==` section whose only non-blank content is a
 * single pointer template targeting `category`. Non-Gallery sections (such as
 * Merchandise), sections with extra content or subsections, and masked regions
 * are left alone.
 */
export function removeCategoryGallerySection(
  client: WikiClient,
  text: string,
  category: string,
  options: RemoveGallerySectionOptions,
): { text: string; rewrites: Rewrite[] } {
  const names = new Set(options.pointers.map(templateName));
  if (names.size === 0) return { text, rewrites: [] };

  const target = new client.Title(category, CATEGORY_NS).toText();
  const from = options.from ?? target;
  const { masked, regions } = mask(text);
  const lines = masked.split('\n');
  const rewrites: Rewrite[] = [];

  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i]!;
    if (!/^[ \t]*==[ \t]*gallery[ \t]*==[ \t]*$/i.test(heading.replace(/\uE000\d+\uE001/g, ''))) continue;

    let next = i + 1;
    while (next < lines.length && headingLevel(lines[next]!) === undefined) next++;
    // Keep the heading if subsections follow.
    if (next < lines.length && headingLevel(lines[next]!)! > 2) continue;

    const nonBlank = lines.slice(i + 1, next).map((line) => line.trim()).filter(Boolean);
    if (nonBlank.length !== 1) continue;

    const line = nonBlank[0]!;
    const templates = client.Wikitext.parseTemplates(line, { recursive: false });
    if (templates.length !== 1 || templates[0]!.wikitext.trim() !== line) continue;

    const template = templates[0]!;
    if (!names.has(templateName(String(template.name)))) continue;

    const pages = template.parameters.filter((param) => typeof param.name === 'number' || /^\d+$/.test(String(param.name)));
    const matchesTarget =
      pages.length > 0 &&
      pages.every((param) => {
        const cleaned = param.value.replace(/\uE000\d+\uE001/g, '').trim().replace(/^:/, '');
        const resolved = tryTitle(client, cleaned, 0);
        return resolved !== undefined && resolved.toText() === target;
      });
    if (!matchesTarget) continue;

    rewrites.push(
      { kind: 'template', from, before: unmask(template.wikitext, regions), after: '' },
      { kind: 'template', from, before: unmask(heading.trim(), regions), after: '' },
    );

    if (next === lines.length) {
      let start = i;
      while (start > 0 && lines[start - 1]!.trim() === '') start--;
      lines.splice(start);
      break;
    }
    lines.splice(i, next - i);
    i--;
  }

  return { text: unmask(lines.join('\n'), regions), rewrites };
}

function headingLevel(line: string): number | undefined {
  return /^(={1,6})\s*.+?\s*\1\s*$/.exec(line.replace(/\uE000\d+\uE001/g, ''))?.[1]?.length;
}

function templateName(name: string): string {
  const spaced = name.trim().replaceAll('_', ' ').replace(/^Template:/i, '');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
