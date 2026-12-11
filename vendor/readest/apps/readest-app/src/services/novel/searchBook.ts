import type { BookPoint, ReaderResult, SearchQuery } from '@dsh-reader/protocol';
import { compareBookPoints } from '@dsh-reader/reading-progress';
import { textEndWithinBudget } from '@dsh-reader/reading-ranges';
import { fold } from './chapterLookup';
import { yieldToReader, type NovelIndex } from './novelIndex';
import { formattedSlice, progressAt, splitsCharacter } from './readingWindow';

/** Normalization may expand a ligature or compose several source code points.
 * Translate only the ordered match boundaries we actually need, without a per-character table. */
function sourceOffsets(raw: string, normalized: string) {
  if (raw === normalized || /^[\x00-\x7f\u3400-\u9fff\uff01-\uff5e]*$/.test(raw))
    return (start: number, end: number) => [start, end] as const;
  const clusters = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(raw)[Symbol.iterator]();
  let cluster = clusters.next(), base = 0;
  let length = cluster.done ? 0 : fold(cluster.value.segment).length;
  const locate = (offset: number, end: boolean) => {
    while (!cluster.done && offset >= base + length) {
      base += length; cluster = clusters.next();
      length = cluster.done ? 0 : fold(cluster.value.segment).length;
    }
    if (cluster.done) return raw.length;
    return cluster.value.index + (end ? cluster.value.segment.length : 0);
  };
  return (start: number, end: number) => [locate(start, false), locate(end - 1, true)] as const;
}

async function readSection(load: Promise<string | undefined>, signal?: AbortSignal) {
  if (!signal) return load;
  signal.throwIfAborted();
  let cancel!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([load, canceled]); }
  finally { signal.removeEventListener('abort', cancel); }
}

export async function searchBook(index: NovelIndex, query: SearchQuery, current: number, readingStart: BookPoint,
  cutoff: BookPoint, loadText: (section: number) => Promise<string | undefined>, signal?: AbortSignal): Promise<ReaderResult> {
  const terms = [...new Set((typeof query.query === 'string' ? [query.query] : query.query).map(term => fold(term.trim())).filter(Boolean))];
  const max = Math.max(1, Math.min(20, query.max_matches ?? 8));
  const context = Math.max(0, Math.min(300, query.context_chars ?? 120));
  const matches: NonNullable<ReaderResult['matches']> = [];
  const chapter = index.chapters[current]!;
  const scopeEnd = query.scope === 'before_current' ? readingStart : query.scope === 'current_chapter' ? chapter.end : index.chapters.at(-1)!.end;
  const truncated = compareBookPoints(scopeEnd, cutoff) > 0;
  const end = truncated ? cutoff : scopeEnd;
  const pattern = new RegExp(terms.sort((a, b) => b.length - a.length).map(term => term.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('|'), 'gu');
  const overlap = (terms[0]?.length ?? 1) - 1;
  let last: BookPoint | undefined, damaged = false, lastYield = performance.now();
  let loadedSection = -1, loadedText: string | undefined;
  outer: for (let i = query.scope === 'current_chapter' ? current : 0; terms.length && i < index.chapters.length; i++) {
    const ch = index.chapters[i]!;
    if (compareBookPoints(ch.start, end) >= 0) break;
    const stop = compareBookPoints(ch.end, end) < 0 ? ch.end : end;
    for (let section = ch.start.section; section <= stop.section; section++) {
      signal?.throwIfAborted();
      if (section === stop.section && stop.offset === 0) break;
      const from = section === ch.start.section ? ch.start.offset : 0;
      const until = section === stop.section ? stop.offset : index.sections[section]!.length;
      if (index.sections[section]!.broken) { damaged = true; continue; }
      if (until <= from) continue;
      if (performance.now() - lastYield >= 16) {
        await yieldToReader(); signal?.throwIfAborted(); lastYield = performance.now();
      }
      if (section !== loadedSection) { loadedSection = section; loadedText = await readSection(loadText(section), signal); }
      signal?.throwIfAborted();
      if (loadedText === undefined) { damaged = true; continue; }
      const raw = loadedText.slice(from, splitsCharacter(loadedText, until) ? until - 1 : until);
      const normalized = fold(raw);
      let offsets: ReturnType<typeof sourceOffsets> | undefined;
      let previousEnd = 0;
      for (let base = 0; base < normalized.length;) {
        const boundary = Math.min(normalized.length, base + 32_768);
        const window = normalized.slice(base, boundary + overlap);
        pattern.lastIndex = 0;
        let consumed = boundary;
        for (let hit; (hit = pattern.exec(window)) && base + hit.index < boundary;) {
          offsets ??= sourceOffsets(raw, normalized);
          consumed = Math.max(consumed, base + pattern.lastIndex);
          const [start, finish] = offsets(base + hit.index, base + pattern.lastIndex);
          if (start < previousEnd) continue;
          previousEnd = finish;
          let low = start;
          for (let n = 0; n < context && low > 0; n++) {
            if (--low > 0 && /[\uDC00-\uDFFF]/.test(raw[low]!) && /[\uD800-\uDBFF]/.test(raw[low - 1]!)) low--;
          }
          const high = textEndWithinBudget(raw, finish, raw.length, context);
          const progress = progressAt(index, { section, offset: from + start });
          matches.push({ chapter_id: ch.chapter_id, title: ch.title, chapter_number: ch.chapter_number, volume_title: ch.volume_title,
            progress, snippet: formattedSlice(raw, low, high, Infinity).text });
          last = { section, offset: from + high };
          if (matches.length === max) break outer;
        }
        base = consumed;
        if (performance.now() - lastYield >= 16) {
          await yieldToReader(); signal?.throwIfAborted(); lastYield = performance.now();
        }
      }
    }
  }
  return { status: 'ok', matches, returned_matches: matches.length, total_matches: matches.length, match_limit_reached: matches.length === max,
    truncated_by_spoiler: truncated, stopReason: 'completed', last,
    ...(damaged ? { warnings: ['部分页面文件损坏已跳过'] } : {}) };
}
