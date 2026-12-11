import type { BookPoint } from '@dsh-reader/protocol';
import type { NovelIndex } from './novelIndex';

export const absoluteOffset = (index: NovelIndex, point: BookPoint) => index.sections[point.section]!.start + point.offset;
export const progressAt = (index: NovelIndex, point: BookPoint) =>
  (100 * absoluteOffset(index, point) / index.totalChars).toFixed(1) + '%';

export function pointAtOffset(index: NovelIndex, offset: number): BookPoint {
  let low = 0, high = index.sections.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (index.sections[mid]!.start <= offset) low = mid;
    else high = mid;
  }
  return { section: low, offset: offset - index.sections[low]!.start };
}

export function chapterIndexAt(index: NovelIndex, point: BookPoint) {
  const offset = absoluteOffset(index, point);
  let low = 0, high = index.chapters.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (absoluteOffset(index, index.chapters[mid]!.start) <= offset) low = mid;
    else high = mid;
  }
  return low;
}

function paragraphBoundary(paragraphs: [number, number][], offset: number, start: boolean) {
  let low = 0, high = paragraphs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (start ? paragraphs[mid]![0] < offset : paragraphs[mid]![1] <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function progressAnchor(index: NovelIndex, target: number, width: number) {
  const point = pointAtOffset(index, target), paragraphs = index.sections[point.section]!.paragraphs;
  const next = paragraphBoundary(paragraphs, point.offset, true);
  const candidates = [paragraphs[next - 1]?.[0], paragraphs[next]?.[0]].filter((offset): offset is number => offset !== undefined);
  const nearest = candidates.sort((a, b) => Math.abs(a - point.offset) - Math.abs(b - point.offset))[0];
  // In a huge single paragraph, keep the requested position inside the excerpt.
  return nearest !== undefined && Math.abs(nearest - point.offset) < width / 2 ? { section: point.section, offset: nearest } : point;
}

/** Prefer the closest complete paragraph inside the window, keeping the anchor inside. */
export function snapWindowEdge(index: NovelIndex, edge: BookPoint, anchor: BookPoint, start: boolean) {
  const paragraphs = index.sections[edge.section]!.paragraphs;
  const i = paragraphBoundary(paragraphs, edge.offset, start);
  const offset = start ? paragraphs[i]?.[0] : paragraphs[i - 1]?.[1];
  if (offset === undefined) return edge;
  const snapped = { section: edge.section, offset };
  const distance = absoluteOffset(index, anchor) - absoluteOffset(index, snapped);
  return (start ? distance > 0 : distance < 0) ? snapped : edge;
}

const invisible = (code: number) => (code >= 0x200b && code <= 0x200d) || code === 0x2060 || code === 0xfeff;
const indent = (code: number) => code === 32 || code === 0x3000;
export const splitsCharacter = (text: string, offset: number) => offset > 0 && offset < text.length &&
  /[\uDC00-\uDFFF]/.test(text[offset]!) && /[\uD800-\uDBFF]/.test(text[offset - 1]!);

/** Reconstruct formatting state at a UTF-16 cursor, including a cursor in the middle of a line. */
function preceding(text: string, offset: number, initialBreaks: number) {
  let breaks = 0;
  while (offset > 0) {
    const code = text.charCodeAt(--offset);
    if (invisible(code) || indent(code)) continue;
    if (code !== 10) return { lineStart: breaks > 0, breaks };
    if (++breaks === 2) return { lineStart: true, breaks };
  }
  return { lineStart: true, breaks: Math.min(2, breaks + initialBreaks) };
}

export function trailingBreaks(text: string) { return preceding(text, text.length, 0).breaks; }

/** Count only emitted Unicode characters. Offsets always address the untouched section. */
export function formattedSlice(text: string, from: number, until: number, budget: number, initialBreaks = 0) {
  let { lineStart, breaks } = preceding(text, from, initialBreaks);
  let end = from, run = from, count = 0, output = '';
  while (end < until) {
    const code = text.codePointAt(end)!;
    const size = code > 0xffff ? 2 : 1;
    if (end + size > until) break;
    if (invisible(code) || (lineStart && indent(code)) || (code === 10 && breaks >= 2)) {
      output += text.slice(run, end);
      run = end += size;
      continue;
    }
    if (count >= budget) break;
    lineStart = code === 10;
    breaks = lineStart ? breaks + 1 : 0;
    count++; end += size;
  }
  return { text: output + text.slice(run, end), end, count, breaks };
}
