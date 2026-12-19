import { mask } from './references.ts';

export interface ImagePlacement {
  file: string;
  anchor: string;
  line: string;
}

/** Insert one plain gallery line at an exact, unique line boundary. Both
 * planning and execution use this function on the original revision. */
export function placeGalleryImage(content: string, { file, anchor, line }: ImagePlacement): string {
  const name = file.slice(5);
  if (!file.startsWith('File:') || !name.trim() || name.trim() !== name ||
      /[\x00-\x1f\x7f<>[\]{}#|:]/.test(name) || !line.startsWith(name + '|') ||
      !line.slice(name.length + 1).trim() || /[\x00-\x1f\x7f<>[\]{}|]/.test(line.slice(name.length + 1)) ||
      line.trimEnd() !== line || line.includes('~~~')) {
    throw new Error('Expected one gallery line with the named file and a plain caption.');
  }

  const { masked } = mask(content);
  const start = masked.indexOf(anchor);
  const end = start + anchor.length;
  if (!anchor.endsWith('\n') || start < 0 || start !== masked.lastIndexOf(anchor) ||
      (start > 0 && masked[start - 1] !== '\n') || !content.includes(anchor) ||
      content.indexOf(anchor) !== content.lastIndexOf(anchor)) {
    throw new Error('Missing or ambiguous gallery anchor.');
  }
  const previous = [...masked.slice(0, end).matchAll(/<\/?gallery\b[^>]*>/gi)].at(-1)?.[0];
  const next = masked.slice(end).match(/<\/?gallery\b[^>]*>/i)?.[0];
  if (!previous || /^<\/|\/>$/.test(previous) || !next || !/^<\/gallery\s*>$/i.test(next)) {
    throw new Error('Anchor must end inside an existing gallery.');
  }
  const normalize = (s: string) => s.replace(/[ _]+/g, ' ').toLowerCase();
  if (normalize(masked).includes(normalize(name))) throw new Error('Image already referenced on this page.');
  const offset = content.indexOf(anchor) + anchor.length;
  return content.slice(0, offset) + line + '\n' + content.slice(offset);
}
