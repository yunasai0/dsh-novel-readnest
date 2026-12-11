import { md5 } from 'js-md5';
import { CFI, type BookDoc, type TOCItem } from '@/libs/document';
import type { FileSystem } from '@/types/system';
import { isChapterId, type BookChapter, type BookPoint } from '@dsh-reader/protocol';
export { isChapterId } from '@dsh-reader/protocol';
import { compareBookPoints, isBookPoint } from '@dsh-reader/reading-progress';
import { extractBookText, sectionIndexSteps, type SectionText } from './text';
import { fingerprintText, indexHeading, txtBlockCfi, type IndexHeading, type SectionIndexData } from './sectionIndex';
import { bakeLocationsAndCfis, bakeSectionLocations } from '@/services/nav/locations';
import { cleanNovelTitle, isProseHeading, ordinalHeadingOf, parseHeadingStructure, volumeNumberOf } from '@dsh-reader/chapter-numbers';

export const NOVEL_INDEX_VERSION = 3;
export class NoExtractableTextError extends Error {}

export interface IndexedChapter extends BookChapter {
  start: BookPoint;
  end: BookPoint;
  href: string;
  cfi?: string;
  source: 'toc' | 'heading' | 'fallback';
  part_index?: number;
  number_source?: 'explicit' | 'inferred';
  original_title?: string;
  aliases?: string[];
  issues: string[];
}

export interface NovelIndex {
  version: number;
  bookHash: string;
  bookStructure: 'standard' | 'multi_volume' | 'unnumbered_titles' | 'unsectioned';
  totalChars: number;
  sections: { href: string; start: number; length: number; nonempty: boolean; broken?: true; fingerprint: string; paragraphs: [number, number][] }[];
  chapters: IndexedChapter[];
  issues: string[];
}

type Mark = { title: string; href: string; fragment?: string; volume?: string; group: boolean };
type Boundary = { point: BookPoint; title: string; source: IndexedChapter['source']; volume?: string;
  tentativeOrdinal?: boolean; inferred?: number;
  original?: string; aliases?: string[]; cfi?: string; issues: string[] };
const cleanTitle = (value: string) => cleanNovelTitle(value).slice(0, 160);
const sectionKey = (book: BookDoc, i: number) => book.sections[i]!.href ?? book.sections[i]!.id ?? String(i);
function spanAt(text: SectionText, offset: number) {
  if (!offset) return text.spans[0];
  let first = 0, last = text.spans.length;
  while (first < last) {
    const middle = (first + last) >>> 1;
    if (text.spans[middle]!.end <= offset) first = middle + 1;
    else last = middle;
  }
  return text.spans[first] ?? text.spans.at(-1);
}

function rangeAt(doc: Document, text: SectionText, offset: number) {
  const range = doc.createRange();
  const span = spanAt(text, offset);
  if (span) range.setStart(span.node, Math.max(0, Math.min(span.node.length, offset - span.start)));
  else range.selectNodeContents(doc.body);
  range.collapse(true);
  return range;
}

export function yieldToReader() {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  if (typeof MessageChannel === 'undefined') {
    return typeof setImmediate === 'function' ? new Promise<void>(resolve => setImmediate(resolve)) : Promise.resolve();
  }
  return new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
    port2.postMessage(null);
  });
}

function printedHeadings(headings: IndexHeading[], blockCount: number) {
  const dense = new Set<number>();
  for (let first = 0; first < headings.length;) {
    let last = first + 1;
    while (last < headings.length && headings[last]!.blockIndex === headings[last - 1]!.blockIndex + 1) last++;
    const run = headings.slice(first, last);
    if (run.filter(h => h.kind === 'major' || h.kind === 'chapter' || h.kind === 'ordinal').length >= 3) {
      const tail = run.at(-1)!;
      const beginsBody = tail.blockIndex + 1 < blockCount && run.slice(0, -1).some(h => h.title === tail.title);
      for (let i = first; i < last - Number(beginsBody); i++) dense.add(headings[i]!.offset);
    }
    first = last;
  }
  return dense;
}

function inferOrdinals(boundaries: Boundary[]) {
  const groups = new Map<string, { boundary: Boundary; number: number }[]>();
  let titles = 0;
  for (const boundary of boundaries) {
    if (boundary.source === 'fallback') continue;
    titles++;
    const ordinal = ordinalHeadingOf(boundary.title);
    if (!ordinal) continue;
    const group = groups.get(ordinal.pattern) ?? [];
    group.push({ boundary, number: ordinal.number });
    groups.set(ordinal.pattern, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2 || (group.length < 5 && group.length < titles * 0.4)) continue;
    let rises = 0, falls = 0, netGain = 0;
    for (let i = 1; i < group.length; i++) {
      const current = group[i]!, prior = group[i - 1]!;
      if (current.boundary.volume !== prior.boundary.volume) continue;
      netGain += current.number - prior.number;
      if (current.number > prior.number) rises++;
      if (current.number < prior.number) falls++;
    }
    if (rises > falls && netGain > 0) for (const item of group) item.boundary.inferred = item.number;
  }
  return boundaries.filter(b => !b.tentativeOrdinal || b.inferred !== undefined);
}

function classifyBook(chapters: IndexedChapter[]): NovelIndex['bookStructure'] {
  const authored = chapters.filter(c => c.kind === 'chapter');
  if (!authored.length) return 'unsectioned';
  if (new Set(authored.map(c => c.volume_title).filter(Boolean)).size > 1) return 'multi_volume';
  return authored.some(c => c.chapter_number !== undefined) ? 'standard' : 'unnumbered_titles';
}

async function domSection(doc: Document, yieldIfDue: () => Promise<void> | undefined) {
  const steps = sectionIndexSteps(doc);
  let step = steps.next();
  while (!step.done) {
    const pause = yieldIfDue();
    if (pause) await pause;
    step = steps.next();
  }
  const body = step.value;
  const txtHeadingAttr = doc.body.getAttribute('data-readest-txt-heading');
  const headings: IndexHeading[] = [];
  let blockCount = 0;
  for (const block of body.blocks) {
    if (block.blockIndex % 512 === 0) {
      const pause = yieldIfDue();
      if (pause) await pause;
    }
    if (block.excluded) continue;
    const heading = indexHeading(block.tagName, block.text, block.offset, blockCount++, txtHeadingAttr);
    if (heading) headings.push(heading);
  }
  const data: SectionIndexData = { length: body.text.length, nonempty: body.paragraphs.length > 0,
    fingerprint: fingerprintText(body.text), paragraphs: body.paragraphs.map(({ start, end }) => [start, end]),
    headings, blockCount, txtHeadingAttr, txtRepairAttr: doc.body.getAttribute('data-readest-txt-heading-repair') };
  return { data, body, doc };
}

/** Resolve sibling headings together: foliate otherwise enumerates all siblings for each CFI. */
function domCfis(doc: Document, body: SectionText, boundaries: Boundary[]) {
  const result = new Map<number, string>();
  const groups = new Map<Element, Map<Element, number>>();
  for (const { point: { offset } } of boundaries) {
    const span = spanAt(body, offset), el = span?.node.parentElement;
    if (!span || span.start !== offset || !el?.parentElement || el === doc.body ||
      el.firstChild !== span.node || el.hasAttribute('cfi-skip') || el.parentElement.hasAttribute('cfi-skip')) continue;
    const head = doc.head;
    if (!offset && head && doc.documentElement.firstElementChild === head && head.nextElementSibling === doc.body &&
      !head.hasAttribute('cfi-inert') && !head.hasAttribute('cfi-skip') && !doc.body.id && !doc.body.hasAttribute('cfi-skip') &&
      el.parentElement === doc.body && doc.body.firstElementChild === el && !el.id) {
      result.set(offset, txtBlockCfi(0));
    } else {
      const group = groups.get(el.parentElement) ?? new Map<Element, number>();
      group.set(el, offset);
      groups.set(el.parentElement, group);
    }
  }
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const elements = [...group.keys()];
    try {
      const cfis = CFI.fromElements(elements);
      if (cfis.length === elements.length) elements.forEach((el, i) =>
        result.set(group.get(el)!, cfis[i]!.slice(0, -1) + '/1:0)'));
    } catch { /* Unusual node trees use the full CFI implementation. */ }
  }
  return result;
}

/** Build once, in spine order. No source document or existing CFI is rewritten. */
export async function buildNovelIndex(book: BookDoc, bookHash: string,
  onProgress?: (completed: number, total: number) => void): Promise<NovelIndex> {
  const sections: NovelIndex['sections'] = [];
  const issues: string[] = [];
  let totalChars = 0;
  const marks = new Map<number, Mark[]>();
  const byHref = new Map(book.sections.map((_section, i) => [sectionKey(book, i), i]));
  const decode = (value: string) => { try { return decodeURI(value); } catch { return value; } };
  function visit(items: TOCItem[], inherited?: string) {
    let volume = inherited;
    for (const item of items) {
      const title = cleanTitle(item.label ?? '');
      const parsed = parseHeadingStructure(title);
      const partGroup = !!item.subitems?.length && /^part\b/i.test(title);
      const authoredChapter = parsed.majorHeading && !partGroup;
      const group = (!authoredChapter && !!item.subitems?.length) || (!!parsed.volumeTitle && !parsed.chapterHeading);
      let split: ReturnType<BookDoc['splitTOCHref']>;
      try { split = book.splitTOCHref(item.href); }
      catch {
        issues.push('malformed_toc_href: ' + item.href);
        if (item.subitems) visit(item.subitems, volume);
        continue;
      }
      if (group && title && !/^(目录|正文|contents|table of contents)$/i.test(title)) volume = title;
      const [path, fragment] = split;
      const section = typeof path === 'string' ? byHref.get(path) ?? byHref.get(decode(path)) : undefined;
      if (section !== undefined && title) {
        const list = marks.get(section) ?? [];
        list.push({ title, href: item.href, fragment: fragment ? String(fragment) : undefined, volume, group });
        marks.set(section, list);
      } else if (item.href && !item.subitems?.length) issues.push('broken_toc: ' + title);
      // A chapter's subsections remain inside that chapter, rather than truncating its read range.
      if (item.subitems && !authoredChapter) visit(item.subitems, volume);
    }
  }
  visit(book.toc ?? []);
  let boundaries: Boundary[] = [];
  let volume: string | undefined;
  let firstText: BookPoint | undefined;
  const fingerprints = new Set<string>();
  let lastYield = performance.now();
  const yieldIfDue = () => {
    if (performance.now() - lastYield >= 20) {
      return yieldToReader().then(() => { lastYield = performance.now(); });
    }
    return undefined;
  };
  const supplied = book.precomputedNovelSections;
  delete book.precomputedNovelSections;
  const precomputed = supplied?.length === book.sections.length &&
    book.sections.every((_, i) => supplied[i]?.href === sectionKey(book, i)) ? supplied : undefined;
  const documents = new Map<number, Promise<Document | undefined>>();
  const readAheadBudget = 4 * 1024 * 1024;
  let nextDocument = 0, bufferedBytes = 0;
  const cost = (i: number) => {
    const size = book.sections[i]!.size;
    return size > 0 && size < readAheadBudget / 2 ? size : readAheadBudget;
  };
  const readDocument = async (section: number) => {
    while (nextDocument < book.sections.length && documents.size < 12) {
      const size = cost(nextDocument);
      if (bufferedBytes + size > readAheadBudget) break;
      const source = book.sections[nextDocument]!;
      documents.set(nextDocument++, Promise.resolve().then(() => source.createDocument()).catch(() => undefined));
      bufferedBytes += size;
    }
    const doc = await documents.get(section);
    documents.delete(section);
    bufferedBytes -= cost(section);
    return doc?.body ? domSection(doc, yieldIfDue) : undefined;
  };

  for (let section = 0; section < book.sections.length; section++) {
    const pause = yieldIfDue();
    if (pause) await pause;
    onProgress?.(section, book.sections.length);
    const href = sectionKey(book, section);
    const prepared = precomputed?.[section];
    const dom = prepared ? undefined : await readDocument(section);
    const data = prepared ?? dom?.data;
    if (!data) {
      sections.push({ href, start: totalChars, length: 0, nonempty: false, broken: true, fingerprint: fingerprintText(''), paragraphs: [] });
      issues.push('broken_section: ' + href);
      continue;
    }
    const { length, nonempty, fingerprint, paragraphs, headings, txtHeadingAttr } = data;
    sections.push({ href, start: totalChars, length, nonempty, fingerprint, paragraphs });
    totalChars += length;
    if (!nonempty) continue;
    firstText ??= { section, offset: 0 };
    const duplicate = fingerprints.has(fingerprint);
    fingerprints.add(fingerprint);
    if (duplicate) issues.push('duplicate_text: ' + href);
    if (txtHeadingAttr === 'contents') {
      boundaries.push({ point: { section, offset: 0 }, title: '目录（原文）', source: 'fallback', issues: ['printed_contents'] });
      continue;
    }
    const dense = printedHeadings(headings, data.blockCount);
    const byTitle = new Map<string, number>();
    for (const heading of headings) {
      if (!dense.has(heading.offset) && !byTitle.has(heading.title)) byTitle.set(heading.title, heading.offset);
    }
    const candidates = new Map<number, Boundary>();
    const groupTitles = new Set<string>();
    for (const mark of marks.get(section) ?? []) {
      volume = mark.volume ?? volume;
      if (mark.group) { groupTitles.add(mark.title); continue; }
      if (txtHeadingAttr === 'generated' || (txtHeadingAttr && isProseHeading(mark.title))) continue;
      let offset = byTitle.get(mark.title) ?? 0;
      if (mark.fragment) {
        const anchor = dom?.body.anchorOffset(decodeURIComponentSafe(mark.fragment), mark.fragment);
        if (anchor === undefined) { issues.push('broken_anchor: ' + mark.href); continue; }
        offset = anchor;
      }
      if (offset >= length || dense.has(offset)) continue;
      const previous = candidates.get(offset);
      if (previous) {
        previous.aliases = [...new Set([...(previous.aliases ?? []), mark.title])];
        previous.issues.push('duplicate_toc_anchor');
      } else candidates.set(offset, { point: { section, offset }, title: mark.title, source: 'toc', volume, issues: [] });
    }
    const hasToc = candidates.size > 0;
    const majorToc = [...candidates.values()].some(candidate => parseHeadingStructure(candidate.title).majorHeading);
    const numbered = headings.some(h => h.kind === 'chapter' || h.kind === 'major');
    for (const heading of headings) {
      if (dense.has(heading.offset) || heading.offset >= length) continue;
      const parsed = parseHeadingStructure(heading.title);
      if (parsed.volumeTitle) volume = parsed.volumeTitle;
      if (groupTitles.has(heading.title)) { volume = heading.title; continue; }
      if (heading.kind === 'volume') continue;
      const existing = candidates.get(heading.offset);
      if (existing) {
        existing.volume = parsed.volumeTitle ?? existing.volume ?? volume;
        if ((heading.kind === 'major' || heading.kind === 'chapter') && existing.title !== heading.title) {
          existing.original = existing.title;
          existing.title = heading.title;
          existing.issues.push('toc_title_mismatch');
        }
      } else if (heading.kind === 'major' || heading.kind === 'ordinal' || (!majorToc && heading.kind === 'chapter') ||
        (!hasToc && !numbered && heading.semantic)) {
        candidates.set(heading.offset, { point: { section, offset: heading.offset }, title: heading.title,
          source: 'heading', volume, issues: heading.semantic ? [] : ['inferred_heading'],
          tentativeOrdinal: heading.kind === 'ordinal' && !heading.semantic });
      }
    }
    const sorted = [...candidates.values()].sort((a, b) => a.point.offset - b.point.offset);
    const cfis = dom ? domCfis(dom.doc, dom.body, sorted) : new Map(headings.map(h => [h.offset, txtBlockCfi(h.blockIndex)]));
    for (const boundary of sorted) {
      if (data.txtRepairAttr === 'mixed') boundary.issues.push('mixed_heading_body');
      if (duplicate) boundary.issues.push('duplicate_text');
      try {
        const offset = boundary.point.offset;
        const local = (!offset && prepared?.firstNodeCfi) || cfis.get(offset) ||
          (dom && CFI.fromRange(rangeAt(dom.doc, dom.body, offset)));
        if (local) boundary.cfi = CFI.joinIndir(book.sections[section]!.cfi ?? CFI.fake.fromIndex(section), local);
      } catch { /* Some non-EPUB formats support href navigation only. */ }
      boundaries.push(boundary);
    }
  }
  boundaries = inferOrdinals(boundaries);
  if (!firstText) throw new NoExtractableTextError('这本书没有可提取的正文。');
  if (!boundaries.length || compareBookPoints(boundaries[0]!.point, firstText) > 0) {
    boundaries.unshift({ point: firstText, title: '未分章正文', source: 'fallback', issues: ['unsectioned'] });
  }
  const last = sections.length - 1;
  const end = { section: last, offset: sections[last]!.length };
  const chapters: IndexedChapter[] = boundaries.map((boundary, i) => {
    const parsed = parseHeadingStructure(boundary.title);
    const volumeTitle = parsed.volumeTitle ?? boundary.volume;
    const volumeNumber = volumeTitle && volumeNumberOf(volumeTitle);
    const number = boundary.source === 'fallback' ? undefined : parsed.chapterNumber ?? boundary.inferred;
    const chapter_id = 'ch_' + md5(`${bookHash}:v${NOVEL_INDEX_VERSION}:${boundary.point.section}:${boundary.point.offset}`).slice(0, 16);
    return { chapter_id, title: boundary.title, kind: boundary.source === 'fallback' ? 'unsectioned' : 'chapter',
      ...(number !== undefined ? { chapter_number: number, number_source: parsed.chapterNumber ? 'explicit' : 'inferred' } : {}),
      ...(parsed.partIndex ? { part_index: parsed.partIndex } : {}),
      ...(volumeTitle ? { volume_title: volumeTitle } : {}), ...(volumeNumber ? { volume_number: volumeNumber } : {}), source: boundary.source,
      ...(boundary.original ? { original_title: boundary.original } : {}),
      ...(boundary.aliases ? { aliases: boundary.aliases } : {}), issues: boundary.issues,
      start: boundary.point, end: boundaries[i + 1]?.point ?? end,
      href: sectionKey(book, boundary.point.section) + '#dsh-novel-' + chapter_id,
      ...(boundary.cfi ? { cfi: boundary.cfi } : {}) };
  });
  const seenTitles = new Set<string>();
  chapters.forEach((chapter, i) => {
    chapter.previous_id = chapters[i - 1]?.chapter_id;
    chapter.next_id = chapters[i + 1]?.chapter_id;
    if (seenTitles.has(chapter.title)) chapter.issues.push('repeated_title');
    seenTitles.add(chapter.title);
  });
  const index: NovelIndex = { version: NOVEL_INDEX_VERSION, bookHash, sections, chapters, issues, totalChars, bookStructure: classifyBook(chapters) };
  if (!validNovelIndex(index, book, bookHash)) throw new Error('小说索引校验失败：正文范围不连续。');
  onProgress?.(book.sections.length, book.sections.length);
  return index;
}

function decodeURIComponentSafe(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function validNovelIndex(value: unknown, book: BookDoc, hash: string): value is NovelIndex {
  if (!value || typeof value !== 'object') return false;
  const data = value as NovelIndex;
  if (data.version !== NOVEL_INDEX_VERSION || data.bookHash !== hash || !Array.isArray(data.sections) ||
    !Array.isArray(data.issues) || !data.issues.every(issue => typeof issue === 'string') ||
    !Number.isSafeInteger(data.totalChars) || data.totalChars < 1 ||
    !['standard', 'multi_volume', 'unnumbered_titles', 'unsectioned'].includes(data.bookStructure) ||
    data.sections.length !== book.sections.length || !Array.isArray(data.chapters) || !data.chapters.length) return false;
  if (data.sections.some((section, i) => !section || section.href !== sectionKey(book, i) ||
    !Number.isSafeInteger(section.length) || section.length < 0 || typeof section.nonempty !== 'boolean' ||
    section.start !== (i ? data.sections[i - 1]!.start + data.sections[i - 1]!.length : 0) ||
    (section.broken !== undefined && (section.broken !== true || section.length !== 0)) ||
    section.nonempty !== (section.length > 0) ||
    typeof section.fingerprint !== 'string' || !/^[a-f0-9]{32}$/.test(section.fingerprint) || !Array.isArray(section.paragraphs) ||
    section.nonempty !== (section.paragraphs.length > 0) ||
    section.paragraphs.some((pair, j) => !Array.isArray(pair) || pair.length !== 2 ||
      !pair.every((offset) => Number.isSafeInteger(offset) && offset >= 0 && offset <= section.length) ||
      pair[0] > pair[1] || (j > 0 && section.paragraphs[j - 1]![1] > pair[0])))) return false;
  const firstSection = data.sections.findIndex((section) => section.nonempty);
  const lastSection = data.sections.at(-1);
  if (!lastSection || data.totalChars !== lastSection.start + lastSection.length) return false;
  if (firstSection < 0 || !isBookPoint(data.chapters[0]?.start) ||
    compareBookPoints(data.chapters[0]!.start, { section: firstSection, offset: 0 }) !== 0) return false;
  const ids = new Set<string>();
  const validPoint = (point: BookPoint) => isBookPoint(point) && point.section < data.sections.length &&
    point.offset <= data.sections[point.section]!.length;
  return data.chapters.every((chapter, i) => {
    if (!chapter || !isChapterId(chapter.chapter_id) || ids.has(chapter.chapter_id) ||
      typeof chapter.title !== 'string' || !chapter.title || !Array.isArray(chapter.issues) ||
      !['chapter', 'unsectioned'].includes(chapter.kind) || !['toc', 'heading', 'fallback'].includes(chapter.source) ||
      typeof chapter.href !== 'string' ||
      (chapter.part_index !== undefined && (!Number.isSafeInteger(chapter.part_index) || chapter.part_index < 1)) ||
      (chapter.chapter_number !== undefined && (!Number.isSafeInteger(chapter.chapter_number) || chapter.chapter_number < 1 ||
        !['explicit', 'inferred'].includes(chapter.number_source!))) ||
      (chapter.number_source !== undefined && chapter.chapter_number === undefined) ||
      !validPoint(chapter.start) || !validPoint(chapter.end) || compareBookPoints(chapter.start, chapter.end) >= 0 ||
      (i > 0 && compareBookPoints(data.chapters[i - 1]!.end, chapter.start) !== 0)) return false;
    ids.add(chapter.chapter_id);
    return chapter.previous_id === data.chapters[i - 1]?.chapter_id && chapter.next_id === data.chapters[i + 1]?.chapter_id;
  }) && data.chapters.at(-1)!.end.section === data.sections.length - 1 &&
    data.chapters.at(-1)!.end.offset === data.sections.at(-1)!.length && data.bookStructure === classifyBook(data.chapters);
}

/** Text indexing and its disk cache are optional additions to a readable EPUB. */
export async function prepareNovelIndex(fs: Pick<FileSystem, 'readFile' | 'writeFile' | 'createDir'>,
  book: BookDoc, hash: string, onProgress?: (completed: number, total: number) => void) {
  if (book.novelIndex && validNovelIndex(book.novelIndex, book, hash)) {
    delete book.precomputedNovelSections;
    return book.novelIndex;
  }
  delete book.novelIndex;
  delete book.novelIndexUnavailable;
  const path = `${hash}/novel-index.json`;
  try {
    const stored: unknown = JSON.parse(await fs.readFile(path, 'Books', 'text') as string);
    if (validNovelIndex(stored, book, hash)) {
      delete book.precomputedNovelSections;
      return (book.novelIndex = stored);
    }
  } catch { /* Missing or obsolete derived data is rebuilt from the unchanged book. */ }
  let index: NovelIndex;
  try {
    index = await buildNovelIndex(book, hash, onProgress);
  } catch (error) {
    book.novelIndexUnavailable = error instanceof NoExtractableTextError
      ? error.message : '暂时无法为这本书建立正文索引。';
    return undefined;
  }
  book.novelIndex = index;
  try {
    await fs.createDir(hash, 'Books', true);
    await fs.writeFile(path, 'Books', JSON.stringify(index));
  } catch (error) {
    console.warn('Unable to cache the novel index', error);
  }
  return index;
}

const installed = new WeakSet<BookDoc>();
export function installNovelNavigation(book: BookDoc) {
  const index = book.novelIndex;
  if (!index) {
    if (book.novelIndexUnavailable) {
      // Keep publisher links and native resolution; use section sizes without parsing pages again.
      if (book.toc?.length) {
        bakeLocationsAndCfis(book.toc, book.sections, (href) => {
          try { return book.splitTOCHref(href); } catch { return []; }
        });
      } else {
        bakeSectionLocations(book.sections);
      }
    }
    return;
  }
  // All chapter anchors are already in the index; byte-based locations need no document parsing.
  bakeSectionLocations(book.sections);
  const locationAt = (point: BookPoint) => {
    const location = book.sections[point.section]?.location;
    if (!location) return undefined;
    const length = index.sections[point.section]!.length;
    return { ...location, current: location.current + Math.floor((location.next - location.current) *
      (length ? Math.min(point.offset / length, 1) : 0)) };
  };
  book.toc = index.chapters.map((chapter, i) => {
    const location = locationAt(chapter.start);
    return { id: i, index: chapter.start.section,
      label: chapter.volume_title && !chapter.title.startsWith(chapter.volume_title) ? `${chapter.volume_title} · ${chapter.title}` : chapter.title,
      href: chapter.href, ...(chapter.cfi ? { cfi: chapter.cfi } : {}),
      ...(location ? { location: { ...location, next: locationAt(chapter.end)?.current ?? location.next } } : {}) };
  });
  if (installed.has(book)) return;
  installed.add(book);
  const native = book as BookDoc & {
    resolveHref(href: string): unknown;
    getTOCFragment(doc: Document, id: string): Node | null;
  };
  const resolveHref = native.resolveHref?.bind(book);
  const fragment = native.getTOCFragment?.bind(book);
  const byHref = new Map(index.chapters.map((chapter) => [chapter.href, chapter]));
  const byFragment = new Map(index.chapters.map((chapter) => ['dsh-novel-' + chapter.chapter_id, chapter]));
  native.resolveHref = (href) => {
    const chapter = byHref.get(href);
    return chapter ? { index: chapter.start.section, anchor: (doc: Document) =>
      rangeAt(doc, extractBookText(doc), chapter.start.offset) } : resolveHref?.(href);
  };
  native.getTOCFragment = (doc, id) => {
    const chapter = byFragment.get(id);
    return chapter ? rangeAt(doc, extractBookText(doc), chapter.start.offset).startContainer : fragment?.(doc, id) ?? null;
  };
}
