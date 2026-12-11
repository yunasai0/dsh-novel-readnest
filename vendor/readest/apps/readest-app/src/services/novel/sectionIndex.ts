import { isProseHeading, ordinalHeadingOf, parseHeadingStructure, splitMixedHeading } from '@dsh-reader/chapter-numbers';

export interface IndexHeading {
  title: string;
  offset: number;
  blockIndex: number;
  semantic: boolean;
  kind: 'major' | 'chapter' | 'volume' | 'ordinal' | 'title';
}

export interface SectionIndexData {
  length: number;
  nonempty: boolean;
  fingerprint: string;
  paragraphs: [number, number][];
  headings: IndexHeading[];
  blockCount: number;
  txtHeadingAttr: string | null;
  txtRepairAttr: string | null;
}

export interface PrecomputedNovelSection extends SectionIndexData {
  href: string;
  firstNodeCfi?: string;
}

/** Four interleaved 32-bit lanes over UTF-16 code units. Used only for duplicate detection. */
export function fingerprintText(text: string) {
  let a = 0x243f6a88, b = 0x85a308d3, c = 0x13198a2e, d = 0x03707344;
  let i = 0;
  for (; i + 3 < text.length; i += 4) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x85ebca77);
    b = Math.imul(b ^ text.charCodeAt(i + 1), 0xc2b2ae3d);
    c = Math.imul(c ^ text.charCodeAt(i + 2), 0x27d4eb2f);
    d = Math.imul(d ^ text.charCodeAt(i + 3), 0x165667b1);
  }
  if (i < text.length) a = Math.imul(a ^ text.charCodeAt(i++), 0x85ebca77);
  if (i < text.length) b = Math.imul(b ^ text.charCodeAt(i++), 0xc2b2ae3d);
  if (i < text.length) c = Math.imul(c ^ text.charCodeAt(i), 0x27d4eb2f);
  const mix = (a + b + c + d + text.length) | 0;
  const hex = (word: number) => {
    let n = Math.imul(word ^ (word >>> 16), 0x85ebca6b);
    n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
    return ((n ^ (n >>> 16)) >>> 0).toString(16).padStart(8, '0');
  };
  return hex(a + mix) + hex(b + mix) + hex(c + mix) + hex(d + mix);
}

export function indexHeading(tag: string, raw: string, offset: number, blockIndex: number, txt: string | null): IndexHeading | undefined {
  const semantic = tag !== 'p';
  if ((semantic && txt === 'generated') || raw.length > 512) return undefined;
  const parsed = parseHeadingStructure((txt && splitMixedHeading(raw)?.title) || raw);
  const title = parsed.cleanTitle;
  if (!title || title.length > 100 || isProseHeading(title)) return undefined;
  const kind = parsed.chapterHeading && !/[。！？!?；;]/.test(title) ? (parsed.majorHeading ? 'major' : 'chapter')
    : parsed.volumeTitle && !parsed.chapterHeading ? 'volume' : ordinalHeadingOf(title) ? 'ordinal' : 'title';
  if (!semantic && kind === 'title') return undefined;
  return { title, offset, blockIndex, semantic, kind };
}

// The writer emits flat, attribute-free h1/h2/h3/p children of an XHTML body after a head.
// Even CFI steps count element siblings, /1:0 is the start of the child's only text node.
export const txtBlockCfi = (blockIndex: number) => `epubcfi(/4/${2 * (blockIndex + 1)}/1:0)`;

const xmlEntities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Read only the writer's escaped flat blocks, before ZIP compression, without an HTML/XML parser. */
export function precomputeTxtSection(href: string, body: string, txtHeadingAttr: string, txtRepairAttr: string): PrecomputedNovelSection {
  const paragraphs: [number, number][] = [];
  const headings: IndexHeading[] = [];
  const parts: string[] = [];
  let length = 0, blockCount = 0;
  let firstNodeCfi: string | undefined;
  for (const match of body.matchAll(/<(h[1-6]|p)>([^<]*)<\/\1>/g)) {
    const tag = match[1]!;
    // A NUL makes foliate recover the XHTML as HTML, whose body-text parser drops that character.
    const text = match[2]!.replace(/&(amp|lt|gt|quot|apos);|\u0000/g, (_, entity?: string) => entity ? xmlEntities[entity]! : '');
    const blockIndex = blockCount++;
    if (!text.trim()) continue;
    if (length) length += 2;
    const start = length;
    length += text.length;
    paragraphs.push([start, length]);
    parts.push(text);
    firstNodeCfi ??= txtBlockCfi(blockIndex);
    const heading = indexHeading(tag, text, start, blockIndex, txtHeadingAttr);
    if (heading) headings.push(heading);
  }
  return { href, length, nonempty: length > 0, fingerprint: fingerprintText(parts.join('\n\n')), paragraphs,
    headings, blockCount, txtHeadingAttr, txtRepairAttr, firstNodeCfi };
}
