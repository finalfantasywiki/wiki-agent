import { mask } from './references.ts';

export const layouts = ['gallery', 'left', 'right', 'multiple', 'section', 'block'] as const;

export interface ImagePlacement {
  file: string;
  anchor: string;
  line: string;
  layout?: typeof layouts[number] | undefined;
}

const normalize = (s: string) => s.replace(/[ _]+/g, ' ').toLowerCase();

function validate(image: ImagePlacement, masked: string) {
  const { file, line } = image;
  const name = file.slice(5);
  const caption = line.slice(name.length + 1);
  // Single brackets in titles like [chi] are plain text. Reject links,
  // template parameters, HTML and any additional lines.
  if (!file.startsWith('File:') || !name.trim() || name.trim() !== name ||
      /[\x00-\x1f\x7f<>[\]{}#|:]/.test(name) || !line.startsWith(name + '|') ||
      !caption.trim() || /[\x00-\x1f\x7f<>{}|\[\]]/.test(caption.replace(/\[[\w -]+\]/g, '')) ||
      line.trimEnd() !== line || line.includes('~~~')) {
    throw new Error('Expected one gallery line with the named file and a plain caption.');
  }
  const key = normalize(name);
  // Compare complete filenames. A suffix may also occur in a longer title.
  const pattern = new RegExp('(?:^|file:|image:|[=|]) *' + RegExp.escape(key) + ' *(?=[|\\]\\n]|$)', 'm');
  if (pattern.test(normalize(masked))) throw new Error('Image already referenced on this page.');
  return key;
}

function markup(group: ImagePlacement[]): string {
  const first = group[0]!;
  const lines = group.map((image) => image.line).join('\n') + '\n';
  switch (first.layout ?? 'gallery') {
    case 'gallery': return lines;
    case 'left':
    case 'right':
      if (group.length !== 1) throw new Error('A thumbnail needs one file.');
      return '[[File:' + first.line.replace('|', '|thumb|' + first.layout + '|') + ']]\n';
    case 'section':
    case 'block':
      return (first.layout === 'section' ? '==Gallery==\n' : '') + '<gallery>\n' + lines + '</gallery>\n\n';
    case 'multiple': {
      if (group.length < 2) throw new Error('A comparison needs multiple files.');
      const pairs = group.map(({ line }, i) => {
        const [name, caption] = line.split('|');
        return `|image${i + 1}=${name}\n|caption${i + 1}=${caption}`;
      });
      return '{{multiple image\n|direction=vertical\n|align=left\n|width=200\n' + pairs.join('\n') + '\n}}\n';
    }
  }
}

/** Resolve every location against the original revision. Insert from the end
 * so that earlier offsets are unaffected by the new markup. */
export function placeImages(content: string, title: string, images: ImagePlacement[]) {
  const { masked } = mask(content);
  const seen = new Set<string>();
  let hasGallery = /^==\s*Gallery\s*==\s*$/im.test(masked);
  const blocks = [...Map.groupBy(images, (image) => image.anchor).values()].map((group) => {
    const first = group[0]!;
    const { anchor, layout = 'gallery' } = first;
    for (const image of group) {
      if ((image.layout ?? 'gallery') !== layout) throw new Error('Conflicting layouts at one anchor.');
      const key = validate(image, masked);
      if (seen.has(key)) throw new Error('Duplicate placement on one page.');
      seen.add(key);
    }
    const start = masked.indexOf(anchor);
    const raw = content.indexOf(anchor);
    if (!anchor.trim() || !anchor.endsWith('\n') || start < 0 || start !== masked.lastIndexOf(anchor) ||
        (start > 0 && masked[start - 1] !== '\n') || raw < 0 || raw !== content.lastIndexOf(anchor)) {
      throw new Error('Missing or ambiguous gallery anchor.');
    }
    const append = layout === 'gallery';
    const pos = start + (append ? anchor.length : 0);
    const previous = [...masked.slice(0, pos).matchAll(/<\/?gallery\b[^>]*>/gi)].at(-1)?.[0];
    const next = masked.slice(pos).match(/<\/?gallery\b[^>]*>/i)?.[0];
    const inside = previous && !/^<\/|\/>$/.test(previous);
    if (append && (!inside || !next || !/^<\/gallery\s*>$/i.test(next))) throw new Error('Anchor must end inside an existing gallery.');
    if (!append && inside) throw new Error('Cannot nest image blocks inside a gallery.');
    if (layout === 'section') {
      if (hasGallery) throw new Error('Gallery section already exists.');
      hasGallery = true;
    }
    const insert = markup(group);
    const after = append ? anchor + insert : insert + anchor;
    return { offset: raw + (append ? anchor.length : 0), insert, rewrite: { kind: 'gallery' as const, from: title, before: anchor, after } };
  });
  let text = content;
  for (const { offset, insert } of blocks.toSorted((a, b) => b.offset - a.offset)) {
    text = text.slice(0, offset) + insert + text.slice(offset);
  }
  return { text, rewrites: blocks.map((block) => block.rewrite) };
}
