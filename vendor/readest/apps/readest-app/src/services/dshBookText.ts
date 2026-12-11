import type { BookDoc } from '@/libs/document';
import type { BookPoint, BookRange, BookRequest, ReaderResult } from '@dsh-reader/protocol';
import { compareBookPoints } from '@dsh-reader/reading-progress';
import { clipBookRanges, countTextCharacters, mergeBookRanges, textEndWithinBudget, validBookRange } from '@dsh-reader/reading-ranges';
import { budgetNotice, directoryRecovery, novelError, spoilerNotice } from '@dsh-reader/novel-errors';
import { buildNovelIndex, type IndexedChapter } from './novel/novelIndex';
import { extractBookText, paragraphAt, type SectionText } from './novel/text';
import { chapterEntry, directory, lookupChapters, spoilerResult } from './novel/chapterLookup';
import { absoluteOffset, chapterIndexAt, formattedSlice, pointAtOffset, progressAnchor, progressAt, snapWindowEdge, splitsCharacter, trailingBreaks } from './novel/readingWindow';
import { searchBook } from './novel/searchBook';
export { comparable, extractBookText, paragraphAt, textOffset } from './novel/text';

export function createBookText(book: BookDoc, bookHash: string) {
  const sections = new Map<number, Promise<{ doc: Document; body: SectionText } | undefined>>();
  const plainSections = new Map<number, string>();
  let cachedChars = 0;
  const index = (async () => {
    if (book.novelIndex) return book.novelIndex;
    if (book.novelIndexUnavailable) throw new Error(book.novelIndexUnavailable);
    return (book.novelIndex = await buildNovelIndex(book, bookHash));
  })();
  void index.catch(() => {});
  function load(section: number) {
    if (book.novelIndex?.sections[section]?.broken) return Promise.resolve(undefined);
    const cached = sections.get(section);
    if (cached) { sections.delete(section); sections.set(section, cached); return cached; }
    const source = book.sections[section];
    if (!source) return Promise.resolve(undefined);
    const pending = Promise.resolve().then(() => source.createDocument())
      .then((doc) => {
        if (!doc?.body) return;
        const body = extractBookText(doc), expected = book.novelIndex?.sections[section]?.length;
        if (expected !== undefined && body.text.length !== expected) return;
        return { doc, body };
      }).catch(() => undefined);
    sections.set(section, pending);
    if (sections.size > 5) sections.delete(sections.keys().next().value!);
    void pending.then(value => { if (!value && sections.get(section) === pending) sections.delete(section); });
    return pending;
  }
  // Search retains only strings, bounded in both entries and UTF-16 units. A huge
  // section lives only for the duration of its scan and never occupies the DOM cache.
  async function plainText(section: number) {
    const cached = plainSections.get(section);
    if (cached !== undefined) {
      plainSections.delete(section); plainSections.set(section, cached);
      return cached;
    }
    if (book.novelIndex?.sections[section]?.broken) return undefined;
    const loaded = sections.get(section);
    const text = loaded ? (await loaded)?.body.text : await Promise.resolve().then(async () => {
      const doc = await book.sections[section]!.createDocument();
      return doc?.body ? extractBookText(doc).text : undefined;
    }).catch(() => undefined);
    if (text !== undefined && text.length <= 2_000_000 && !plainSections.has(section)) {
      plainSections.set(section, text); cachedChars += text.length;
      while (cachedChars > 2_000_000 || plainSections.size > 24) {
        const oldest = plainSections.keys().next().value!;
        cachedChars -= plainSections.get(oldest)!.length; plainSections.delete(oldest);
      }
    }
    return text;
  }
  async function chapterAt(point: BookPoint) {
    const data = await index;
    const chapter = data.chapters[chapterIndexAt(data, point)];
    return chapter && compareBookPoints(chapter.start, point) <= 0 && compareBookPoints(point, chapter.end) < 0 ? chapter : undefined;
  }
  async function paragraphNumber(point: BookPoint) {
    const chapter = await chapterAt(point);
    if (!chapter) return 1;
    const data = await index;
    let count = 0;
    for (let section = chapter.start.section; section <= point.section; section++) {
      for (const [start, end] of data.sections[section]!.paragraphs) {
        if (section === chapter.start.section && end <= chapter.start.offset) continue;
        if (section === point.section && start > point.offset) break;
        count++;
      }
    }
    return Math.max(1, count);
  }
  async function location(point: BookPoint, end = false) {
    const data = await index;
    let section = point.section, offset = point.offset;
    while (end && offset === 0 && section > 0) offset = data.sections[--section]!.length;
    const source = await load(section);
    const probe = { section, offset: end ? Math.max(0, offset - 1) : offset };
    const paragraph = source?.body.paragraphs[paragraphAt(source.body, probe.offset)];
    return { paragraph: await paragraphNumber(probe),
      character: source && paragraph ? countTextCharacters(source.body.text.slice(paragraph.start, offset)) + 1 : 1 };
  }

  async function moveCharacters(point: BookPoint, count: number, forward: boolean, boundary?: BookPoint) {
    const data = await index;
    let section = point.section, offset = point.offset;
    while (count > 0) {
      if (boundary && section === boundary.section && offset >= boundary.offset) return { point: boundary, clipped: true };
      if (data.sections[section]?.broken) {
        const adjacent = section + (forward ? 1 : -1);
        if (!data.sections[adjacent]) break;
        section = adjacent; offset = forward ? 0 : data.sections[section]!.length;
        continue;
      }
      const source = await load(section);
      if (!source || offset > source.body.text.length) break;
      if (forward && offset === source.body.text.length) {
        if (section + 1 >= data.sections.length || count < 2) break;
        section++; offset = 0; count -= 2; continue;
      }
      if (!forward && offset === 0) {
        if (!section || count < 2) break;
        offset = data.sections[--section]!.length; count -= 2; continue;
      }
      const text = source.body.text;
      const end = boundary?.section === section ? Math.min(text.length, boundary.offset) : text.length;
      while (count && (forward ? offset < end : offset > 0)) {
        if (forward) offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
        else if (splitsCharacter(text, --offset)) offset--;
        count--;
      }
    }
    return { point: { section, offset }, clipped: false };
  }

  async function anchorCharacters(ranges: BookRange[], cap: number) {
    let total = 0;
    for (const range of ranges) {
      for (let section = range.start.section; section <= range.end.section; section++) {
        if (section === range.end.section && range.end.offset === 0) break;
        const source = await load(section);
        if (!source) continue;
        const from = section === range.start.section ? range.start.offset : 0;
        const until = section === range.end.section ? range.end.offset : source.body.text.length;
        const end = textEndWithinBudget(source.body.text, from, until, cap - total);
        total += countTextCharacters(source.body.text.slice(from, end));
        if (total >= cap) return total;
      }
    }
    return total;
  }

  async function answer(request: BookRequest, signal?: AbortSignal): Promise<ReaderResult> {
    signal?.throwIfAborted();
    if (book.novelIndexUnavailable) return novelError('TEXT_INDEX_UNAVAILABLE', book.novelIndexUnavailable,
      '可以继续翻阅原书，或根据用户提供的内容讨论。');
    const data = await index;
    const { chapters } = data;
    const { query, snapshot, protectedReading, resume } = request;
    const cap = 'max_chars' in query ? query.max_chars : undefined;
    const limit = Math.max(0, Math.min(cap ?? Infinity, Math.floor(request.limit)));
    const bookEnd = { section: data.sections.length - 1, offset: data.sections.at(-1)!.length };
    if (snapshot.indexVersion !== undefined && snapshot.indexVersion !== data.version) return novelError(
      'INDEX_CHANGED', '本书的章节索引已经更新，原定位不能继续使用。', '请重新获取当前阅读位置或查询目录，再发起读取。', { next_call: directoryRecovery });
    const cutoff = protectedReading ? request.cutoff : bookEnd;
    const allowed = (chapter: IndexedChapter) => !protectedReading || compareBookPoints(chapter.start, cutoff) < 0;
    const readingStart = (snapshot.reading ?? snapshot).start;
    const current = chapterIndexAt(data, readingStart);
    if (query.kind === 'contents') return directory(data, current, query, cutoff, resume);
    if (query.kind === 'search') return searchBook(data, query, current, readingStart, cutoff, plainText, signal);
    const warnings = new Set<string>();
    let otherMatches: ReaderResult['other_matches'];
    let clipped = false;
    async function preview(chapter: IndexedChapter, remaining: number) {
      const end = compareBookPoints(chapter.end, cutoff) < 0 ? chapter.end : cutoff;
      let result = '';
      for (let s = chapter.start.section; s <= end.section && remaining > 0; s++) {
        signal?.throwIfAborted();
        const from = s === chapter.start.section ? chapter.start.offset : 0;
        const until = s === end.section ? end.offset : data.sections[s]!.length;
        if (until <= from) continue;
        const raw = await plainText(s);
        if (!raw) continue;
        const separator = result ? '\n\n'.slice(0, remaining) : '';
        const chunk = formattedSlice(raw, from, until, remaining - separator.length);
        result += separator + chunk.text;
        remaining -= separator.length + chunk.count;
      }
      return result;
    }
    let ranges: BookRange[];
    if (query.kind === 'near') {
      ranges = mergeBookRanges(snapshot.selection?.ranges ??
        (snapshot.selection?.start ? [{ start: snapshot.selection.start, end: snapshot.selection.end }] :
          snapshot.currentSelectionRanges ?? snapshot.visibleRanges ?? [{ start: snapshot.start, end: snapshot.end }]));
      if (!ranges.length) return novelError('POSITION_UNAVAILABLE', '当前讨论片段没有可靠的正文定位。',
        '请回到当前书页，重新选择原文或发送消息。');
      const anchorStart = { ...ranges[0]!.start }, anchorEnd = { ...ranges.at(-1)!.end };
      const anchorSize = await anchorCharacters(ranges, limit);
      const first = ranges[0]!, last = ranges.at(-1)!;
      let section = first.start.section;
      let paragraphs = data.sections[section]!.paragraphs;
      let p = paragraphs.findIndex(([, end]) => end > first.start.offset);
      if (p < 0) p = Math.max(0, paragraphs.length - 1);
      for (let n = 0; n < query.before; n++) {
        if (p > 0) p--;
        else if (section > 0) { section--; paragraphs = data.sections[section]!.paragraphs; p = paragraphs.length - 1; }
        else break;
      }
      if (paragraphs[p]) first.start = { section, offset: paragraphs[p]![0] };
      section = last.end.section;
      let tailOffset = last.end.offset;
      while (tailOffset === 0 && section > 0) tailOffset = data.sections[--section]!.length;
      paragraphs = data.sections[section]!.paragraphs;
      p = paragraphs.findIndex(([, end]) => end >= tailOffset);
      if (p < 0) p = Math.max(0, paragraphs.length - 1);
      for (let n = 0; n < query.after; n++) {
        if (p + 1 < paragraphs.length) p++;
        else if (section + 1 < data.sections.length) { section++; paragraphs = data.sections[section]!.paragraphs; p = 0; }
        else break;
      }
      if (paragraphs[p]) last.end = { section, offset: paragraphs[p]![1] };
      // Optional context must not displace the current page/selection when one paragraph is huge.
      const spare = Math.max(0, limit - anchorSize - 8);
      const wantBefore = Math.min(6000, query.before_chars ?? 1000), wantAfter = Math.min(4000, query.after_chars ?? 500);
      const before = Math.min(wantBefore, Math.floor(spare * wantBefore / (wantBefore + wantAfter || 1)));
      const after = Math.min(wantAfter, spare - before);
      const { point: nearestStart } = await moveCharacters(anchorStart, before, false);
      const { point: nearestEnd, clipped: atBoundary } = await moveCharacters(anchorEnd, after, true,
        protectedReading && compareBookPoints(cutoff, bookEnd) < 0 ? cutoff : undefined);
      clipped = atBoundary && (query.after_chars !== undefined || compareBookPoints(last.end, cutoff) > 0);
      if (query.before_chars !== undefined || compareBookPoints(first.start, nearestStart) < 0)
        first.start = snapWindowEdge(data, nearestStart, anchorStart, true);
      if (query.after_chars !== undefined || compareBookPoints(last.end, nearestEnd) > 0)
        last.end = snapWindowEdge(data, nearestEnd, anchorEnd, false);
      ranges = mergeBookRanges(ranges);
    } else if (query.kind === 'progress') {
      const target = Math.round(query.progress * data.totalChars);
      if (protectedReading && target >= absoluteOffset(data, cutoff) && compareBookPoints(cutoff, bookEnd) < 0) return spoilerResult();
      const width = Math.min(4000, cap ?? 4000, data.totalChars);
      const anchor = progressAnchor(data, target, width);
      const low = Math.max(0, Math.min(absoluteOffset(data, anchor) - Math.floor(width / 2), data.totalChars - width));
      const start = snapWindowEdge(data, pointAtOffset(data, low), anchor, true);
      const end = snapWindowEdge(data, pointAtOffset(data, low + width), anchor, false);
      // Progress is measured in UTF-16. Align an edge that lands inside an astral character.
      for (const edge of [start, end]) {
        if (edge.offset && compareBookPoints(edge, cutoff) <= 0) {
          const raw = await plainText(edge.section);
          if (raw && splitsCharacter(raw, edge.offset)) edge.offset += edge === start ? -1 : 1;
        }
      }
      ranges = [{ start, end }];
    } else if (query.kind === 'segments') {
      ranges = mergeBookRanges(query.ranges);
    } else {
      const result = await lookupChapters(data, current, query, cutoff, limit, preview);
      if (!('ranges' in result)) return result;
      ranges = mergeBookRanges(result.ranges);
      clipped = result.clipped;
      for (const warning of result.warnings) warnings.add(warning);
      otherMatches = result.other_matches;
    }
    if (ranges.some((range) => !validBookRange(range) || !data.sections[range.start.section] ||
      !data.sections[range.end.section] || range.start.offset > data.sections[range.start.section]!.length ||
      range.end.offset > data.sections[range.end.section]!.length)) return novelError('POSITION_OUTDATED',
        '正文定位与当前书籍文件不一致。', '请重新打开本书并获取当前阅读位置，不要自行修改游标。');
    const resolvedRanges = ranges;
    clipped ||= protectedReading && ranges.some((range) => compareBookPoints(range.end, cutoff) > 0);
    ranges = clipBookRanges(ranges, resume ?? { section: 0, offset: 0 }, cutoff);
    if (!ranges.length) return clipped ? spoilerResult() : { status: 'ok', chapters: [], stopReason: 'completed', resolvedRanges, deliveredRanges: [] };
    const excerpts: NonNullable<ReaderResult['chapters']> = [];
    const deliveredRanges: BookRange[] = [];
    const skippedRanges: BookRange[] = [];
    let remaining = limit;
    let next: BookPoint | undefined;
    let last: BookPoint | undefined;
    const canonicalEnd = (section: number, offset: number): BookPoint => {
      while (section + 1 < data.sections.length && offset === data.sections[section]!.length) { section++; offset = 0; }
      return { section, offset };
    };
    outer: for (const requested of ranges) {
      for (let i = chapterIndexAt(data, requested.start); i < chapters.length; i++) {
        const chapter = chapters[i]!;
        if (!allowed(chapter) || compareBookPoints(chapter.start, requested.end) >= 0) break;
        const from = compareBookPoints(requested.start, chapter.start) > 0 ? requested.start : chapter.start;
        const until = compareBookPoints(requested.end, chapter.end) < 0 ? requested.end : chapter.end;
        const previous = excerpts.at(-1), previousPart = chapters[i - 1];
        const joined = previous && previousPart && (query.kind === 'numbers' || query.kind === 'title') &&
          chapter.chapter_number !== undefined && previousPart.chapter_number === chapter.chapter_number &&
          chapter.volume_title === previousPart.volume_title && chapter.part_index && previousPart.part_index &&
          previousPart.part_index < chapter.part_index && (previous.part_ids?.at(-1) ?? previous.chapter_id) === previousPart.chapter_id;
        let content = '', complete = true, breaks = joined ? trailingBreaks(previous.text!) : 0;
        let firstRead: BookPoint | undefined, reached: BookPoint | undefined;
        for (let s = from.section; s <= until.section; s++) {
          signal?.throwIfAborted();
          if (s === until.section && until.offset === 0) break;
          let low = s === from.section ? from.offset : 0;
          let high = s === until.section ? until.offset : data.sections[s]!.length;
          if (data.sections[s]!.broken) {
            warnings.add('部分页面文件损坏已跳过'); complete = false;
            skippedRanges.push({ start: { section: s, offset: low }, end: canonicalEnd(s, high) });
            continue;
          }
          if (low >= high) {
            const end = canonicalEnd(s, high);
            if (compareBookPoints({ section: s, offset: low }, end) < 0) deliveredRanges.push({ start: { section: s, offset: low }, end });
            continue;
          }
          if (!remaining) { next = { section: s, offset: low }; break; }
          const source = await load(s);
          if (!source) {
            warnings.add('部分页面文件损坏已跳过'); complete = false;
            skippedRanges.push({ start: { section: s, offset: low }, end: canonicalEnd(s, high) });
            continue;
          }
          if (splitsCharacter(source.body.text, low)) low++;
          if (splitsCharacter(source.body.text, high)) high--;
          if (high <= low) continue;
          const newSection = s > chapter.start.section && low === 0 && (!!firstRead || resume?.section === s && resume.offset === 0);
          if (newSection && !firstRead && resume && s === resume.section && s > 0) {
            const prior = await plainText(s - 1);
            breaks = prior ? trailingBreaks(prior) : 0;
          }
          const separator = newSection || (joined && !firstRead) ? '\n'.repeat(2 - breaks) : '';
          if (remaining <= separator.length) { next = { section: s, offset: low }; break; }
          const chunk = formattedSlice(source.body.text, low, high, remaining - separator.length, s > chapter.start.section ? 2 : 0);
          if (chunk.end > low) {
            firstRead ??= { section: s, offset: low };
            content += separator + chunk.text; remaining -= separator.length + chunk.count;
            breaks = chunk.breaks;
            reached = { section: s, offset: chunk.end };
            deliveredRanges.push({ start: { section: s, offset: low }, end: canonicalEnd(s, chunk.end) });
          }
          if (chunk.end < high) { next = { section: s, offset: chunk.end }; break; }
        }
        if (reached && firstRead && content) {
          const end = compareBookPoints(canonicalEnd(reached.section, reached.offset), until) >= 0 ? until : reached;
          const range = { start: firstRead, end };
          const full = complete && compareBookPoints(firstRead, chapter.start) === 0 && compareBookPoints(end, chapter.end) === 0;
          const locationEnd = await location(reached, true);
          const adjacent = chapters[i + 1];
          const nextId = adjacent && allowed(adjacent) ? adjacent.chapter_id : undefined;
          if (joined) {
            previous.part_ids = [...(previous.part_ids ?? [previous.chapter_id]), chapter.chapter_id];
            previous.text += content; previous.range!.end = end; previous.location!.end = locationEnd;
            previous.next_id = nextId;
            if (!full) previous.coverage = 'partial';
            previous.progress = progressAt(data, previous.range!.start) + ' -> ' + progressAt(data, end);
          } else {
            excerpts.push({ ...chapterEntry(chapter), previous_id: chapter.previous_id, next_id: nextId,
              text: content, coverage: full ? 'full' : 'partial',
              range, progress: progressAt(data, firstRead) + ' -> ' + progressAt(data, end),
              location: { start: await location(firstRead), end: locationEnd } });
          }
          last = end;
        }
        if (next) break outer;
      }
    }
    const sampleLimit = !!next && cap !== undefined && cap <= request.limit;
    const limits: NonNullable<ReaderResult['limits']> = [];
    if (clipped && !next) limits.push('spoiler_limit');
    if (!sampleLimit && (next || (!remaining && clipped))) limits.push('round_budget');
    const notice = [limits.includes('spoiler_limit') ? spoilerNotice : '', limits.includes('round_budget') ? budgetNotice : ''].filter(Boolean).join('\n');
    if (notice && excerpts.length) excerpts[excerpts.length - 1]!.end_notice = notice;
    return { status: limits.length || sampleLimit ? excerpts.length ? 'partial' : 'blocked' : 'ok',
      chapters: excerpts, resolvedRanges, deliveredRanges: mergeBookRanges(deliveredRanges),
      ...(skippedRanges.length ? { skippedRanges: mergeBookRanges(skippedRanges) } : {}),
      ...(warnings.size ? { warnings: [...warnings] } : {}), ...(otherMatches?.length ? { other_matches: otherMatches } : {}),
      ...(last ? { last } : {}), ...(next && !sampleLimit ? { next } : {}),
      ...(limits.length ? { limits, end_notice: notice, message: notice } : {}),
      stopReason: sampleLimit ? 'max_chars' : next ? 'round_budget' : clipped ? 'spoiler_limit' : 'completed' };
  }
  return { load, chapterAt, paragraphNumber, answer, getIndex: () => index };
}

