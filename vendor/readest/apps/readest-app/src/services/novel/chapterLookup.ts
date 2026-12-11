import type { BookChapter, BookPoint, BookRange, BookResult, ChapterQuery, ReaderResult } from '@dsh-reader/protocol';
import { isChapterId } from '@dsh-reader/protocol';
import { volumeMatches } from '@dsh-reader/chapter-numbers';
import { directoryRecovery, novelError, spoilerNotice } from '@dsh-reader/novel-errors';
import { compareBookPoints } from '@dsh-reader/reading-progress';
import { countTextCharacters } from '@dsh-reader/reading-ranges';
import type { BookQuery } from '@dsh-reader/protocol';
import type { IndexedChapter, NovelIndex } from './novelIndex';

export const fold = (text: string) => text.normalize('NFKC').toLowerCase();
const titleMatches = (chapter: IndexedChapter, keyword: string) => !keyword ||
  [chapter.volume_title ? chapter.volume_title + ' ' + chapter.title : chapter.title, chapter.original_title, ...(chapter.aliases ?? [])]
    .some(label => label && fold(label).includes(keyword));
export const chapterEntry = ({ chapter_id, title, kind, chapter_number, volume_title, volume_number }: IndexedChapter): BookChapter =>
  ({ chapter_id, title, kind, chapter_number, volume_title, volume_number });
export const spoilerResult = (): ReaderResult => ({ status: 'blocked', chapters: [], stopReason: 'spoiler_limit',
  limits: ['spoiler_limit'], message: spoilerNotice, end_notice: spoilerNotice });
const nearby = (chapters: IndexedChapter[], current: number, radius: number) => chapters.slice(Math.max(0, current - radius), current + radius + 1);

export function directory(index: NovelIndex, current: number, query: Extract<BookQuery, { kind: 'contents' }>,
  cutoff: BookPoint, resume?: BookPoint): ReaderResult {
  const keyword = fold(query.query?.trim() ?? '');
  const scope = query.around ? nearby(index.chapters, current, 25) : index.chapters;
  const matches = scope.filter(ch => volumeMatches(ch.volume_title, query.volume) && titleMatches(ch, keyword) &&
    (!query.chapter_numbers?.length || query.chapter_numbers.includes(ch.chapter_number ?? -1)));
  const visible = matches.filter(ch => compareBookPoints(ch.start, cutoff) < 0);
  if (!visible.length && matches.length) return spoilerResult();
  const afterCursor = (ch: IndexedChapter) => !resume || compareBookPoints(ch.start, resume) >= 0;
  const page = (items: IndexedChapter[]) => {
    const first = items.findIndex(afterCursor);
    return first < 0 ? [] : items.slice(first, first + 81);
  };
  let batch: IndexedChapter[];
  let output: Pick<BookResult, 'volumes' | 'contents'>;
  if (query.mode === 'volumes') {
    const groups = new Map<string, IndexedChapter[]>();
    for (const chapter of visible) {
      if (!chapter.volume_title) continue;
      const group = groups.get(chapter.volume_title);
      if (group) group.push(chapter);
      else groups.set(chapter.volume_title, [chapter]);
    }
    batch = page(Array.from(groups.values(), group => group[0]!));
    output = { volumes: batch.slice(0, 80).map(first => {
      const group = groups.get(first.volume_title!)!, last = group.at(-1)!;
      return { volume_title: first.volume_title!, volume_number: first.volume_number, chapter_count: group.length,
        first_chapter_id: first.chapter_id, first_title: first.title, last_title: last.title,
        start_chapter_number: first.chapter_number, end_chapter_number: last.chapter_number };
    }) };
  } else {
    batch = page(visible);
    output = { contents: batch.slice(0, 80).map(chapterEntry) };
  }
  const next = batch[80]?.start;
  return { ...output, status: next ? 'partial' : 'ok', stopReason: next ? 'batch_limit' : 'completed',
    last: batch[Math.min(batch.length, 80) - 1]?.start, next };
}

// Index fingerprints identify whole sections. Include slice bounds and every contributing
// section so two different chapters in the same (or partially duplicated) file never collapse.
function duplicateKey(index: NovelIndex, ch: IndexedChapter) {
  const pieces: string[] = [];
  for (let s = ch.start.section; s <= ch.end.section; s++) {
    const section = index.sections[s]!;
    const from = s === ch.start.section ? ch.start.offset : 0;
    const end = s === ch.end.section ? ch.end.offset : section.length;
    if (end > from) pieces.push(section.fingerprint + '/' + from + '/' + end);
  }
  return pieces.join(',');
}

type Lookup = { ranges: BookRange[]; clipped: boolean; warnings: string[]; other_matches: NonNullable<BookResult['other_matches']> } | ReaderResult;

export async function lookupChapters(index: NovelIndex, current: number, query: Exclude<ChapterQuery, { kind: 'progress' }>,
  cutoff: BookPoint, limit: number, preview: (chapter: IndexedChapter, size: number) => Promise<string>): Promise<Lookup> {
  const { chapters } = index;
  const visible = (ch: IndexedChapter) => compareBookPoints(ch.start, cutoff) < 0;
  const missing = (message: string): ReaderResult => {
    const samples = query.kind === 'numbers' && ['unnumbered_titles', 'unsectioned'].includes(index.bookStructure);
    return { ...novelError('CHAPTER_NOT_FOUND', message, samples ? '可按标题、相对章节或全书进度读取，也可用 search_book 查原文。' :
      '请核对原书章号、卷名或目录 ID。', { next_call: { tool: 'novel_chapters', arguments: { around: 'current' } } }),
      ...(samples ? { sample_chapters: nearby(chapters, current, 3).filter(visible).map(chapterEntry) } : {}) };
  };
  const warnings = new Set<string>();
  const others = new Map<string, IndexedChapter>();
  function distinct(items: IndexedChapter[]) {
    if (!items.some(ch => ch.issues.includes('duplicate_text'))) return items;
    const seen = new Set<string>();
    return items.filter(ch => {
      const key = duplicateKey(index, ch);
      if (ch.issues.includes('duplicate_text') && seen.has(key)) {
        warnings.add('原书存在重复收录章节，已返回首次出现处。');
        return false;
      }
      seen.add(key);
      return true;
    });
  }
  function singleChapter(items: IndexedChapter[]) {
    return items.length === 1 || items.every((ch, i) => ch.part_index !== undefined && ch.chapter_number !== undefined &&
      (!i || (items[i - 1]!.next_id === ch.chapter_id && ch.volume_title === items[i - 1]!.volume_title &&
        ch.chapter_number === items[i - 1]!.chapter_number && ch.part_index > items[i - 1]!.part_index!)));
  }
  async function resolve(matches: IndexedChapter[], description: string): Promise<IndexedChapter[] | ReaderResult> {
    if (!matches.length) return missing('找不到' + description + '。');
    const items = distinct(matches.filter(visible));
    if (!items.length) return spoilerResult();
    if (singleChapter(items)) return items;
    const volume = chapters[current]?.volume_title;
    const sameNumber = items[0]!.chapter_number !== undefined && items.every(ch => ch.chapter_number === items[0]!.chapter_number);
    if (volume && (sameNumber || items.every(ch => ch.title === items[0]!.title)) && !(query.kind === 'numbers' && query.volume)) {
      const local = items.filter(ch => ch.volume_title === volume);
      if (local.length && singleChapter(local)) {
        for (const ch of items) if (ch.volume_title !== volume) others.set(ch.chapter_id, ch);
        return local;
      }
    }
    const candidates: NonNullable<BookResult['candidates']> = [];
    let remaining = limit;
    for (const ch of items) {
      if (!remaining) break;
      const sample = await preview(ch, Math.min(50, remaining));
      candidates.push({ ...chapterEntry(ch), preview: sample });
      remaining -= countTextCharacters(sample);
    }
    return { ...novelError('AMBIGUOUS_CHAPTER', description + '有多个可读匹配。', '根据预览选择 chapter_id，再用 read_chapters 读取。'),
      candidates, ...(candidates.length < items.length ? { stopReason: query.max_chars === limit ? 'max_chars' : 'round_budget' } : {}),
      last: items[Math.max(0, candidates.length - 1)]!.start };
  }

  let selected: IndexedChapter[], clipped = false;
  if (query.kind === 'numbers') {
    const matches = (n: number) => chapters.filter(ch => ch.kind === 'chapter' && ch.chapter_number === n && volumeMatches(ch.volume_title, query.volume));
    const first = await resolve(matches(query.start), '原书第 ' + query.start + ' 章');
    if (!Array.isArray(first)) return first;
    if (query.start === query.end) selected = first;
    else {
      const ends = matches(query.end), startIndex = chapters.indexOf(first[0]!);
      if (ends.length && !ends.some(visible)) {
        // The requested range crosses the cutoff. Keep its readable prefix without
        // selecting (or disclosing the number of) competing unread endpoints.
        selected = distinct(chapters.slice(startIndex).filter(visible)); clipped = true;
      } else {
        const last = await resolve(ends, '原书第 ' + query.end + ' 章');
        if (!Array.isArray(last)) return last;
        selected = distinct(chapters.slice(startIndex, chapters.indexOf(last.at(-1)!) + 1));
      }
    }
  } else if (query.kind === 'title') {
    const keyword = fold(query.title_query);
    const found = await resolve(chapters.filter(ch => titleMatches(ch, keyword)), '标题“' + query.title_query + '”');
    if (!Array.isArray(found)) return found;
    selected = found;
  } else if (query.kind === 'relative') {
    const from = current + query.from, to = current + query.to;
    if (to < 0 || from >= chapters.length) return missing('相对位置超出原书章节范围。');
    selected = chapters.slice(Math.max(0, from), to + 1);
  } else {
    const ids = query.kind === 'ids' ? query.chapter_ids : query.kind === 'chapter' ? [query.chapter_id] : [query.start_chapter_id, query.end_chapter_id];
    if (!ids.length || !ids.every(isChapterId)) return novelError('INVALID_ARGUMENTS', '章节 ID 格式不正确。',
      '请复制目录中的 chapter_id。', { next_call: directoryRecovery });
    const byId = new Map(chapters.map(ch => [ch.chapter_id, ch]));
    const found: IndexedChapter[] = [];
    for (const id of new Set(ids)) {
      const chapter = byId.get(id);
      if (!chapter) return missing('章节 ID 不属于当前书籍索引。');
      found.push(chapter);
    }
    selected = query.kind === 'range' ? chapters.slice(chapters.indexOf(found[0]!), chapters.indexOf(found.at(-1)!) + 1) : found;
  }
  if (!selected.length) return novelError('INVALID_ARGUMENTS', '起始章节在原文中位于结束章节之后。',
    '请按目录顺序选择章节或使用 chapter_ids。', { next_call: directoryRecovery });
  return { ranges: selected.map(({ start, end }) => ({ start, end })), clipped, warnings: [...warnings],
    other_matches: Array.from(others.values(), ({ chapter_id, title, volume_title }) => ({ chapter_id, title, volume_title })) };
}
