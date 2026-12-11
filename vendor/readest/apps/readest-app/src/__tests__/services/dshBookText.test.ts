import { assert, describe, expect, it, vi } from 'vitest';
import type { BookDoc } from '@/libs/document';
import { createBookText } from '@/services/dshBookText';
import { buildNovelIndex, installNovelNavigation, NoExtractableTextError, prepareNovelIndex, validNovelIndex } from '@/services/novel/novelIndex';
import { extractBookText, extractSectionForIndex, textOffset } from '@/services/novel/text';
import type { BookPoint, BookQuery, BookRequest } from '@dsh-reader/protocol';

const item = (label: string, href: string, subitems?: BookDoc['toc']) => ({ label, href, id: 0, index: 0, subitems });
const point = (section: number, offset = 0): BookPoint => ({ section, offset });
const prose = '这里是实际小说正文，人物向前走去，故事继续展开。';
function documentBook(documents: Record<string, string>, toc: BookDoc['toc'] = []) {
  return {
    sections: Object.entries(documents).map(([href, html]) => ({ id: href,
      createDocument: async () => new DOMParser().parseFromString(html, 'text/html'),
    })), toc, splitTOCHref: (href: string) => href.split('#'),
  } as unknown as BookDoc;
}
async function reader(documents: Record<string, string>, toc: BookDoc['toc'] = [], hash = 'book-fixture') {
  const book = documentBook(documents, toc);
  book.novelIndex = await buildNovelIndex(book, hash);
  return { book, index: book.novelIndex, text: createBookText(book, hash) };
}
function request(query: BookQuery, cutoff?: BookPoint, resume?: BookPoint, limit = 10000): BookRequest {
  return { id: 'test', query, cutoff: cutoff ?? point(0), limit, resume, protectedReading: !!cutoff,
    snapshot: { title: '测试书', chapter: '正文', firstParagraph: 1, lastParagraph: 1,
      start: point(0), end: point(0, 1) } };
}

describe('canonical novel chapter index', () => {
  it('keeps an image-only EPUB readable with its original navigation and no fabricated text', async () => {
    const toc = [item('画页', 'plate.xhtml')];
    const book = documentBook({ 'plate.xhtml': '<img src="painting.png"/>' }, toc);
    const readSection = vi.spyOn(book.sections[0]!, 'createDocument');
    const fs = { readFile: async () => '', writeFile: vi.fn(), createDir: vi.fn() };
    expect(await prepareNovelIndex(fs as Parameters<typeof prepareNovelIndex>[0], book, 'plate')).toBeUndefined();
    installNovelNavigation(book);
    expect(book.toc).toBe(toc);
    expect(fs.writeFile).not.toHaveBeenCalled();
    const result = await createBookText(book, 'plate').answer(request({ kind: 'near', before: 3, after: 2 }));
    expect(result.error?.code).toBe('TEXT_INDEX_UNAVAILABLE');
    expect(result.message).toContain('没有可提取的正文');
    expect(result.chapters).toBeUndefined();
    expect(readSection).toHaveBeenCalledTimes(1);
    expect((await book.sections[0]!.createDocument()).querySelector('img')?.getAttribute('src')).toBe('painting.png');
  });

  it('retains an index built in memory when its derived cache cannot be persisted', async () => {
    const book = documentBook({ 'one.xhtml': '<p>还能阅读的文字</p>' });
    const fs = { readFile: async () => '', createDir: vi.fn(), writeFile: async () => { throw new Error('cache failed'); } };
    const index = await prepareNovelIndex(fs as Parameters<typeof prepareNovelIndex>[0], book, 'uncached');
    assert.isDefined(index);
    expect(book.novelIndex).toBe(index);
    const result = await createBookText(book, 'uncached').answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }));
    expect(result.chapters?.[0]?.text).toBe('还能阅读的文字');
  });

  it('leaves good publisher links and the spine available beside a malformed link', async () => {
    const toc = [item('坏链接', 'broken%'), item('可读页', 'two.xhtml')];
    const book = documentBook({ 'one.xhtml': '<p>第一页</p>', 'two.xhtml': '<p>第二页</p>' }, toc);
    book.splitTOCHref = href => {
      if (href === 'broken%') throw new URIError('Malformed href');
      return href.split('#');
    };
    const fs = { readFile: async () => '', createDir: vi.fn(), writeFile: vi.fn() };
    const index = await prepareNovelIndex(fs as Parameters<typeof prepareNovelIndex>[0], book, 'bad-link');
    expect(index?.issues).toContain('malformed_toc_href: broken%');
    installNovelNavigation(book);
    expect(book.toc?.map(entry => entry.label)).toEqual(['未分章正文', '可读页']);
    expect((await book.sections[1]!.createDocument()).body.textContent).toBe('第二页');
  });

  it('maps BR paragraphs, ruby and ignored DOM boundaries onto the same UTF-16 text', () => {
    const doc = new DOMParser().parseFromString('<p>甲🙂<br/><br/><ruby>星<rp>(</rp><rt>ほし</rt></ruby>光</p>' +
      '<nav><p>导航</p></nav><div hidden><h1>隐藏</h1></div><h2>第二章</h2>', 'text/html');
    const body = extractSectionForIndex(doc);
    expect(body.text).toBe('甲🙂\n\n星光\n\n导航\n\n第二章');
    expect(body.paragraphs).toEqual([{ start: 0, end: 3 }, { start: 5, end: 7 },
      { start: 9, end: 11 }, { start: 13, end: 16 }]);
    for (const span of body.spans) expect(body.text.slice(span.start, span.end)).toBe(span.node.data);
    expect(body.blocks.map(({ tagName, offset, blockIndex, excluded }) => [tagName, offset, blockIndex, excluded]))
      .toEqual([['p', 0, 0, false], ['p', 9, 1, true], ['h1', 13, 2, true], ['h2', 13, 3, false]]);
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelector('rt')!);
    expect([textOffset(range, body, false), textOffset(range, body, true)]).toEqual([6, 6]);
    range.selectNode(doc.querySelectorAll('br')[0]!);
    expect([textOffset(range, body, false), textOffset(range, body, true)]).toEqual([5, 3]);
  });

  it('keeps failed and bodyless spine entries at zero width and reads across them', async () => {
    const book = documentBook({ a: '<h1>第一章</h1><p>起点</p>', b: '', c: '', d: '<p>终点</p>' });
    book.sections[1]!.createDocument = vi.fn().mockRejectedValue(new Error('bad page'));
    book.sections[2]!.createDocument = async () => new DOMParser().parseFromString('<page/>', 'application/xml');
    const index = book.novelIndex = await buildNovelIndex(book, 'damaged');
    expect(index.sections.slice(1, 3)).toEqual(['b', 'c'].map(href => expect.objectContaining({
      href, length: 0, nonempty: false, broken: true, paragraphs: [], start: index.sections[0]!.length,
    })));
    expect(index.issues).toEqual(['broken_section: b', 'broken_section: c']);
    expect(index.totalChars).toBe(index.sections[0]!.length + 2);
    const answer = await createBookText(book, 'damaged').answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }));
    expect(answer.chapters?.[0]?.text).toBe('第一章\n\n起点\n\n终点');
    expect(answer.warnings).toEqual(['部分页面文件损坏已跳过']);
    expect(book.sections[1]!.createDocument).toHaveBeenCalledOnce();
  });

  it('reports no extractable text when every spine entry is empty or unreadable', async () => {
    const book = documentBook({ a: '<p hidden>隐藏</p>', b: '' });
    book.sections[1]!.createDocument = () => { throw new Error('missing XHTML'); };
    await expect(buildNovelIndex(book, 'empty')).rejects.toBeInstanceOf(NoExtractableTextError);
  });

  it('does not rescan a single long EPUB section for headings or compare DOM points to locate chapter starts', async () => {
    const source = Array.from({ length: 1024 }, (_, i) => `<h2 id="c${i}">第${i + 1}章</h2><p>夜深了。</p>`).join('');
    const doc = new DOMParser().parseFromString(source, 'text/html');
    const book = documentBook({ a: source }, [item('第512章', 'a#c511')]);
    book.sections[0]!.createDocument = async () => doc;
    const scan = vi.spyOn(doc.body, 'querySelectorAll');
    const compare = vi.spyOn(Range.prototype, 'comparePoint');
    const schedulerYield = vi.fn(async () => {});
    const now = vi.spyOn(performance, 'now');
    let clock = 0;
    vi.stubGlobal('scheduler', { yield: schedulerYield });
    now.mockImplementation(() => clock += 12);
    try {
      const index = await buildNovelIndex(book, 'flat');
      expect(index.chapters).toHaveLength(1024);
      expect(index.chapters[511]?.source).toBe('toc');
      expect(index.chapters.at(-1)?.cfi).toContain('[c1023]/1:0');
      expect(scan).not.toHaveBeenCalled();
      expect(compare).not.toHaveBeenCalled();
      expect(schedulerYield.mock.calls.length).toBeGreaterThan(1);
      const text = extractBookText(doc);
      const point = doc.createRange();
      point.selectNode(doc.getElementById('c511')!);
      expect(textOffset(point, text, false)).toBe(index.chapters[511]!.start.offset);
      expect(compare.mock.calls.length).toBeLessThanOrEqual(12);
    } finally {
      scan.mockRestore(); compare.mockRestore(); now.mockRestore(); vi.unstubAllGlobals();
    }
  });

  it.each([
    ['001 惊蛰', '002 夜行', '003 归来'], ['12. 深夜', '13. 夜行', '14. 归来'],
    ['12、反转', '13、夜行', '14、归来'], ['【12】突袭', '【13】夜行', '【14】归来'],
    ['一、初见', '二、夜行', '三、归来'],
  ])('infers rising ordinal titles starting with %s and exposes them to existing number queries', async (...titles) => {
    const { index, text } = await reader({ a: titles.map(t => '<p>' + t + '</p><p>旅人前行。</p>').join('') });
    expect(index.bookStructure).toBe('standard');
    expect(index.chapters.map(c => c.number_source)).toEqual(titles.map(() => 'inferred'));
    const number = titles[0]!.startsWith('0') || titles[0]!.startsWith('一') ? 2 : 13;
    expect((await text.answer(request({ kind: 'numbers', start: number, end: number }))).chapters?.[0]?.chapter_id)
      .toBe(index.chapters[1]!.chapter_id);
  });

  it('declines isolated or descending ordinals, retaining semantic titles and unsplit prose', async () => {
    const titles = ['3. 雨', '2. 云', '1. 风'];
    const { index } = await reader({ a: titles.map(t => '<h1>' + t + '</h1><p>正文。</p>').join('') });
    expect(index.bookStructure).toBe('unnumbered_titles');
    expect(index.chapters.every(c => c.chapter_number === undefined)).toBe(true);
    const lone = await reader({ a: '<p>12、清单</p><p>余下正文。</p>' });
    expect(lone.index.bookStructure).toBe('unsectioned');
  });

  it.each([[5, 13, true], [2, 5, true], [4, 11, false]])(
    'infers the %i rising ordinals among %i authored titles only when the count or share qualifies', async (n, total, inferred) => {
      const source = Array.from({ length: total }, (_, i) => '<h2>' + (i < n ? (i + 1) + '、' : '') + '旅途</h2><p>正文。</p>').join('');
      const { index } = await reader({ a: source });
      expect(index.chapters.filter(c => c.number_source === 'inferred')).toHaveLength(inferred ? n : 0);
    });

  it('keeps current reading near the anchor even inside a huge paragraph', async () => {
    const { text } = await reader({ 'a.xhtml': '<p>' + '甲'.repeat(50000) + '当前位置' + '乙'.repeat(10000) + '</p>' });
    const input = request({ kind: 'near', before: 3, after: 2 }, undefined, undefined, 30000);
    input.snapshot.start = point(0, 50000); input.snapshot.end = point(0, 50100);
    const result = await text.answer(input);
    const body = result.chapters!.map((chapter) => chapter.text).join('');
    expect(body).toContain('当前位置');
    expect(result.chapters?.[0]?.range?.start.offset).toBeGreaterThanOrEqual(49000);
    expect([...body].length).toBeLessThanOrEqual(1600);
  });

  it('uses a live selection as the anchor only when the tool requests nearby text', async () => {
    const { text } = await reader({ 'a.xhtml': '<p>页首' + '甲'.repeat(2000) + '选中片段' + '乙'.repeat(1500) + '</p>' });
    const input = request({ kind: 'near', before: 3, after: 2 });
    input.snapshot.currentSelectionRanges = [{ start: point(0, 2002), end: point(0, 2006) }];
    const selected = (await text.answer(input)).chapters?.[0]?.text;
    expect(selected).toContain('选中片段');
    expect(selected).not.toContain('页首');
    delete input.snapshot.currentSelectionRanges;
    expect((await text.answer(input)).chapters?.[0]?.text).toContain('页首');
  });
  it('reads original chapter numbers, disambiguates volumes, and never falls back to file order', async () => {
    const { text, index } = await reader({
      'a.xhtml': '<h1>第十二章 甲</h1><p>甲卷正文。</p>',
      'b.xhtml': '<h1>第十二章 乙</h1><p>乙卷正文。</p>',
      'c.xhtml': '<h1>第十三章 丙</h1><p>丙卷正文。</p>',
    }, [item('第一卷', '', [item('第十二章 甲', 'a.xhtml')]),
      item('第二卷', '', [item('第十二章 乙', 'b.xhtml'), item('第十三章 丙', 'c.xhtml')])]);
    const preferred = await text.answer(request({ kind: 'numbers', start: 12, end: 12 }));
    expect(preferred.chapters?.map(ch => ch.chapter_id)).toEqual([index.chapters[0]!.chapter_id]);
    expect(preferred.other_matches).toEqual([{ title: '第十二章 乙', volume_title: '第二卷', chapter_id: index.chapters[1]!.chapter_id }]);
    const exact = await text.answer(request({ kind: 'numbers', start: 12, end: 13, volume: '第二卷' }));
    expect(exact.chapters?.map((chapter) => chapter.chapter_number)).toEqual([12, 13]);
    expect(exact.chapters?.map((chapter) => chapter.chapter_id)).toEqual(index.chapters.slice(1).map((chapter) => chapter.chapter_id));
    expect((await text.answer(request({ kind: 'numbers', start: 1, end: 1 }))).error?.code).toBe('CHAPTER_NOT_FOUND');
    const selected = await text.answer(request({ kind: 'ids', chapter_ids: [index.chapters[2]!.chapter_id, index.chapters[0]!.chapter_id] }));
    expect(selected.chapters?.map((chapter) => chapter.title)).toEqual(['第十二章 甲', '第十三章 丙']);
  });

  it('counts Unicode text characters only and resumes without splitting emoji or repeating text', async () => {
    const body = '🙂'.repeat(40000);
    const { text, index } = await reader({ 'a.xhtml': '<h1>第一章</h1><p>' + body + '</p>' });
    const query: BookQuery = { kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id };
    const first = await text.answer(request(query, undefined, undefined, 30000));
    const chunk = first.chapters!.map((chapter) => chapter.text).join('');
    expect([...chunk]).toHaveLength(30000);
    expect(first.stopReason).toBe('round_budget');
    expect(first.chapters!.at(-1)!.end_notice).toContain('30000');
    const second = await text.answer(request(query, undefined, first.next, 30000));
    expect(chunk + second.chapters!.map((chapter) => chapter.text).join('')).toBe('第一章\n\n' + body);
    expect(second.stopReason).toBe('completed');
  });

  it('reports simultaneous spoiler and budget limits without issuing an over-boundary cursor', async () => {
    const { text, index } = await reader({ 'a.xhtml': '<p>' + '甲'.repeat(100) + '</p>' });
    const result = await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }, point(0, 30), undefined, 30));
    expect(result.limits).toEqual(['spoiler_limit', 'round_budget']);
    expect(result.next).toBeUndefined();
    expect(result.chapters?.[0]?.end_notice).toContain('用户尚未读到');
    expect(result.chapters?.[0]?.end_notice).toContain('30000');
  });
  it('recovers decorated headings from previously imported TXT storage chunks', async () => {
    const { index } = await reader({ 'a.xhtml': '<body data-readest-txt-heading="generated"><p>☆、第1章 惊蛰</p><p>' + prose +
      '</p><p>☆、第2章 稗草</p><p>' + prose + '</p></body>' });
    expect(index.chapters.map((chapter) => chapter.title)).toEqual(['第1章 惊蛰', '第2章 稗草']);
  });
  it('uses distinct stable IDs for repeated original chapter numbers without reordering the source', async () => {
    const docs = { 'a.xhtml': '<h1>第一章 初见</h1><p>甲卷正文</p>', 'b.xhtml': '<h1>第一章 重逢</h1><p>乙卷正文</p>' };
    const toc = [item('第一卷', '', [item('第一章 初见', 'a.xhtml')]), item('第二卷', '', [item('第一章 重逢', 'b.xhtml')])];
    const { book, index, text } = await reader(docs, toc);
    expect(index.chapters.map((c) => c.volume_title)).toEqual(['第一卷', '第二卷']);
    expect(new Set(index.chapters.map((c) => c.chapter_id)).size).toBe(2);
    expect((await buildNovelIndex(documentBook(docs, toc), index.bookHash)).chapters.map((c) => c.chapter_id))
      .toEqual(index.chapters.map((c) => c.chapter_id));
    const result = await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[1]!.chapter_id }));
    expect(result.chapters?.[0]?.text).toBe('第一章 重逢\n\n乙卷正文');
    installNovelNavigation(book);
    expect(book.toc?.map((c) => c.label)).toEqual(['第一卷 · 第一章 初见', '第二卷 · 第一章 重逢']);
  });

  it('merges aliases at one anchor and repairs a misleading TOC title using the actual heading', async () => {
    const { index } = await reader({ 'a.xhtml': '<h1 id="one">第十章 真正标题</h1><p>' + prose + '</p><h2 id="two">第九章 倒序章号</h2><p>' + prose + '</p>' },
      [item('错误标题', 'a.xhtml#one'), item('重复入口', 'a.xhtml#one'), item('不存在', 'a.xhtml#missing'), item('第九章 倒序章号', 'a.xhtml#two')]);
    expect(index.chapters).toHaveLength(2);
    expect(index.chapters.map((c) => c.title)).toEqual(['第十章 真正标题', '第九章 倒序章号']);
    expect(index.chapters[0]?.original_title).toBe('错误标题');
    expect(index.chapters[0]?.aliases).toContain('重复入口');
    expect(index.issues).toContain('broken_anchor: a.xhtml#missing');
  });

  it('recognizes real headings but does not turn an embedded printed TOC or prose mention into chapters', async () => {
    const { index } = await reader({ 'a.xhtml': '<p>目录</p><p>第一章 初见</p><p>第二章 夜行</p><p>第三章 重逢</p>' +
      '<p>这是目录之后的说明，以下开始小说正文。</p><h1>第一章 初见</h1><p>' + prose + '</p>' +
      '<p>他说第三章的事情已经过去了。</p><h1>第二章 夜行</h1><p>' + prose + '</p>' });
    expect(index.chapters.map((c) => c.title)).toEqual(['未分章正文', '第一章 初见', '第二章 夜行']);
    expect(index.chapters[0]?.kind).toBe('unsectioned');
  });

  it('keeps a chapter across files and does not expose TXT technical chunks as authored chapters', async () => {
    const { index, text } = await reader({
      'a.xhtml': '<h1>第一章</h1><p>' + prose + '</p>',
      'part.xhtml': '<body data-readest-txt-heading="generated"><h2>2</h2><p>同一章后半段</p></body>',
      'b.xhtml': '<h1>第二章</h1><p>下一章正文</p>',
    }, [item('第一章', 'a.xhtml'), item('2', 'part.xhtml'), item('第二章', 'b.xhtml')]);
    expect(index.chapters.map((c) => c.title)).toEqual(['第一章', '第二章']);
    const result = await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }));
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters?.[0]?.text).toContain('同一章后半段');
    expect(result.chapters?.[0]?.text).not.toContain('下一章正文');
    expect(result.chapters?.[0]?.coverage).toBe('full');
  });

  it('keeps nested subsections inside their authored chapter', async () => {
    const { index, text } = await reader({ 'a.xhtml': '<h1 id="one">第一章</h1><p>开场。</p>' +
      '<h2 id="part">第一节 走进山谷</h2><p>' + prose + '</p><h1 id="two">第二章</h1><p>下一章。</p>' },
      [item('第一章', 'a.xhtml#one', [item('第一节 走进山谷', 'a.xhtml#part')]), item('第二章', 'a.xhtml#two')]);
    expect(index.chapters.map((chapter) => chapter.title)).toEqual(['第一章', '第二章']);
    expect(index.chapters[0]?.volume_title).toBeUndefined();
    const result = await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }));
    expect(result.chapters?.[0]?.text).toContain('第一节 走进山谷');
    expect(result.chapters?.[0]?.text).toContain(prose);
  });

  it('keeps a real first chapter immediately after a repeated printed TOC', async () => {
    const { index } = await reader({ 'a.xhtml': '<p>第一章 初见</p><p>第二章 夜行</p><p>第三章 重逢</p>' +
      '<h1>第一章 初见</h1><p>' + prose + '</p><h1>第二章 夜行</h1><p>' + prose + '</p>' });
    expect(index.chapters.map((chapter) => chapter.title)).toEqual(['未分章正文', '第一章 初见', '第二章 夜行']);
  });

  it('preserves unnumbered headings and duplicate body text with explicit anomaly records', async () => {
    const html = '<h1>雨夜</h1><p>' + prose + '</p><h1>重逢</h1><p>后来发生的故事。</p>';
    const { index, text } = await reader({ 'a.xhtml': html, 'b.xhtml': html });
    expect(index.chapters.map((chapter) => chapter.title)).toEqual(['雨夜', '重逢', '雨夜', '重逢']);
    expect(index.chapters[2]?.issues).toContain('duplicate_text');
    const result = await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[2]!.chapter_id }));
    expect(result.chapters?.[0]?.text).toContain(prose);
  });

  it('continues a cross-file chapter across batches without dropping boundary text', async () => {
    const a = '<h1>第一章</h1><p>' + '甲'.repeat(700) + '</p>';
    const b = '<p>' + '乙'.repeat(700) + '</p>';
    const { index, text } = await reader({ 'a.xhtml': a, 'b.xhtml': b });
    const query: BookQuery = { kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id };
    let resume: BookPoint | undefined;
    let actual = '';
    for (let i = 0; i < 12; i++) {
      const batch = await text.answer(request(query, undefined, resume, 600));
      actual += batch.chapters?.map((chapter) => chapter.text).join('') ?? '';
      resume = batch.next;
      if (!resume) break;
    }
    expect(resume).toBeUndefined();
    expect(actual).toBe('第一章\n\n' + '甲'.repeat(700) + '\n\n' + '乙'.repeat(700));
  });

  it('keeps an unheaded long novel as one unit and reads batches without lost or duplicated characters', async () => {
    const source = '甲'.repeat(15999) + '🙂' + '乙'.repeat(17000);
    const { index, text } = await reader({ 'plain.xhtml': '<p>' + source + '</p>' });
    expect(index.chapters).toHaveLength(1);
    expect(index.chapters[0]?.kind).toBe('unsectioned');
    const query: BookQuery = { kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id };
    let resume: BookPoint | undefined;
    let joined = '';
    for (let n = 0; n < 20; n++) {
      const batch = await text.answer(request(query, undefined, resume, 3000));
      joined += batch.chapters?.map((chapter) => chapter.text).join('') ?? '';
      resume = batch.next;
      if (!resume) break;
    }
    expect(resume).toBeUndefined();
    expect(joined).toBe(source);
  });

  it('clips by the farthest-read boundary and hides unread titles and next IDs', async () => {
    const { index, text } = await reader({ 'a.xhtml': '<h1>第一章</h1><p>' + prose + '</p><h1>第二章</h1><p>未读秘密</p>' });
    const [first, second] = index.chapters;
    const directory = await text.answer(request({ kind: 'contents' }, second!.start));
    expect(directory.contents?.map((c) => c.chapter_id)).toEqual([first!.chapter_id]);
    expect(directory.contents?.[0]?.next_id).toBeUndefined();
    const blocked = await text.answer(request({ kind: 'chapter', chapter_id: second!.chapter_id }, second!.start));
    expect(blocked).toMatchObject({ chapters: [], stopReason: 'spoiler_limit' });
    const partial = await text.answer(request({ kind: 'chapter', chapter_id: first!.chapter_id }, point(0, 12)));
    expect(partial.last).toEqual(point(0, 12));
    expect(partial.next).toBeUndefined();
  });

  it('filters directories by volume/title and rejects old or foreign IDs instead of guessing', async () => {
    const { index, text } = await reader({ 'a.xhtml': '<h1>第一章 初见</h1><p>' + prose + '</p>', 'b.xhtml': '<h1>第一章 重逢</h1><p>' + prose + '</p>' },
      [item('第一卷', '', [item('第一章 初见', 'a.xhtml')]), item('第二卷', '', [item('第一章 重逢', 'b.xhtml')])]);
    expect((await text.answer(request({ kind: 'contents', query: '第二卷' }))).contents?.map((c) => c.chapter_id)).toEqual([index.chapters[1]!.chapter_id]);
    expect((await text.answer(request({ kind: 'chapter', chapter_id: 'section-1' }))).status).toBe('invalid_request');
    expect((await text.answer(request({ kind: 'chapter', chapter_id: 'ch_0000000000000000' }))).status).toBe('not_found');
    const reverse = await text.answer(request({ kind: 'range', start_chapter_id: index.chapters[1]!.chapter_id, end_chapter_id: index.chapters[0]!.chapter_id }));
    expect(reverse.status).toBe('invalid_request');
  });

  it('clips candidates before resolving, preferring the current volume only among readable matches', async () => {
    const { index, text } = await reader({ a: '<h1>第1章 初遇</h1><p>旧事</p>',
      b: '<h1>第1章 重逢</h1><p>往事</p>', c: '<h1>第1章 未读卷名场面</h1><p>秘密</p>' },
    ['甲卷', '乙卷', '未来卷'].map((v, i) => item(v, '', [item(['第1章 初遇', '第1章 重逢', '第1章 未读卷名场面'][i]!, ['a', 'b', 'c'][i]!)])));
    const [a, b, c] = index.chapters;
    const input = request({ kind: 'numbers', start: 1, end: 1 }, b!.start);
    const first = await text.answer(input);
    expect(first.chapters?.[0]?.chapter_id).toBe(a!.chapter_id);
    expect(first.other_matches).toBeUndefined();
    expect(JSON.stringify(first)).not.toContain(b!.title);
    input.snapshot.start = b!.start; input.cutoff = c!.start;
    const second = await text.answer(input);
    expect(second.chapters?.[0]?.chapter_id).toBe(b!.chapter_id);
    expect(second.other_matches?.map(ch => ch.chapter_id)).toEqual([a!.chapter_id]);
    expect(JSON.stringify(second)).not.toContain('未来卷');
    for (const query of [{ kind: 'numbers', start: 1, end: 1, volume: '未来卷' }, { kind: 'title', title_query: '未读卷' }] as const) {
      expect(await text.answer({ ...input, query })).toMatchObject({ status: 'blocked', stopReason: 'spoiler_limit' });
    }
  });

  it('returns the readable prefix of a range with repeated unread endpoints', async () => {
    const { text, index } = await reader({ a: '<h1>第1章</h1><p>可读</p>', b: '<h2>第2章</h2><p>已读</p>',
      c: '<h2>第3章 后记甲</h2><p>秘密甲</p>', d: '<h2>第3章 后记乙</h2><p>秘密乙</p>' });
    const cutoff = index.chapters[2]!.start;
    const result = await text.answer(request({ kind: 'numbers', start: 1, end: 3 }, cutoff));
    expect(result.chapters?.map(ch => ch.chapter_number)).toEqual([1, 2]);
    expect(result.stopReason).toBe('spoiler_limit');
    expect(result.next).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/后记|秘密/);
  });

  it('collapses duplicate chapter slices, but preserves different slices of a repeated section', async () => {
    const html = '<h1>第12章</h1><p>第一次上传</p>', { text, index } = await reader({ a: html, b: html });
    const one = await text.answer(request({ kind: 'numbers', start: 12, end: 12 }));
    expect(one.chapters?.map(ch => ch.chapter_id)).toEqual([index.chapters[0]!.chapter_id]);
    expect(one.warnings?.join('')).toContain('重复');
    const parts = '<h1>第12章</h1><p>甲版本</p><h2>第12章 另记</h2><p>乙版本</p>';
    const multiple = await reader({ a: parts, b: parts });
    const different = await multiple.text.answer(request({ kind: 'numbers', start: 12, end: 12 }));
    expect(different.status).toBe('ambiguous');
    expect(different.candidates?.map(ch => ch.preview)).toEqual([expect.stringContaining('甲版本'), expect.stringContaining('乙版本')]);
  });

  it('joins adjacent ascending chapter parts and clips a partial last part', async () => {
    const { text, index } = await reader({ a: '<h2>第120章（上）</h2><p>上半部</p>',
      b: '<h2>第120章（下）</h2><p>下半部未读秘密</p>', c: '<h2>第121章</h2><p>其他章</p>' });
    const num = { kind: 'numbers' as const, start: 120, end: 120 };
    const result = await text.answer(request(num));
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters![0]).toMatchObject({ text: expect.stringMatching(/上半部[\s\S]*下半部未读秘密/),
      part_ids: index.chapters.slice(0, 2).map(ch => ch.chapter_id), coverage: 'full' });
    const partial = await text.answer(request(num, point(1, index.sections[1]!.length - 4)));
    expect(partial.chapters?.[0]?.text).toContain('下半部');
    expect(JSON.stringify(partial)).not.toContain('未读秘密');
    expect(partial.stopReason).toBe('spoiler_limit');
  });

  it('uses short boundary-safe previews and returns a nearby sample for an unnumbered book', async () => {
    const { text } = await reader({ a: '<h1>雨夜</h1><p>' + '甲'.repeat(100) + '</p>',
      b: '<h2>雨夜续</h2><p>乙未读秘密</p>' });
    const result = await text.answer(request({ kind: 'title', title_query: '雨夜' }, point(1, 6)));
    expect(result.status).toBe('ambiguous');
    expect([...result.candidates![0]!.preview]).toHaveLength(50);
    expect(result.candidates![1]!.preview).toBe('雨夜续\n\n乙');
    expect(JSON.stringify(result)).not.toContain('未读秘密');
    const missing = await text.answer(request({ kind: 'numbers', start: 5, end: 5 }, point(1)));
    expect(missing.status).toBe('not_found');
    expect(missing.sample_chapters?.map(ch => ch.title)).toEqual(['雨夜']);
  });

  it('filters original titles and aliases, reads relative ranges, and hides future relatives', async () => {
    const { index, text } = await reader({ a: '<h1 id="a">第1章 甲</h1><p>正文甲。</p><h2 id="b">第2章 乙</h2><p>正文乙。</p>' +
      '<h2>第3章 丙</h2><p>正文丙。</p>' }, [item('错误原标题', 'a#a'), item('Old Alias', 'a#a')]);
    for (const title of ['原标题', 'ＡＬＩＡＳ']) {
      expect((await text.answer(request({ kind: 'title', title_query: title }))).chapters?.[0]?.chapter_id).toBe(index.chapters[0]!.chapter_id);
      expect((await text.answer(request({ kind: 'contents', query: title }))).contents?.map(ch => ch.chapter_id)).toEqual([index.chapters[0]!.chapter_id]);
    }
    const input = request({ kind: 'relative', from: -2, to: -1 });
    input.snapshot.start = index.chapters[2]!.start;
    expect((await text.answer(input)).chapters?.map(ch => ch.chapter_number)).toEqual([1, 2]);
    input.snapshot.start = index.chapters[1]!.start;
    expect((await text.answer({ ...input, query: { kind: 'relative', from: 0, to: 0 } })).chapters?.[0]?.chapter_number).toBe(2);
    expect((await text.answer({ ...input, protectedReading: true, cutoff: index.chapters[2]!.start,
      query: { kind: 'relative', from: 1, to: 1 } })).stopReason).toBe('spoiler_limit');
  });

  it('paginates at 80, centers a local directory, and summarizes only readable volumes', async () => {
    const headings = (from: number) => Array.from({ length: 60 }, (_, i) =>
      '<h2 id="c' + i + '">第' + (from + i) + '章</h2><p>正文。</p>').join('');
    const { index, text } = await reader({ a: headings(1), b: headings(61) }, [item('第一卷', '', Array.from({ length: 60 }, (_, i) => item('第' + (i + 1) + '章', 'a#c' + i))),
      item('第二卷', '', Array.from({ length: 60 }, (_, i) => item('第' + (i + 61) + '章', 'b#c' + i)))]);
    const first = await text.answer(request({ kind: 'contents' }));
    expect(first.contents).toHaveLength(80);
    expect(first.stopReason).toBe('batch_limit');
    expect(first.contents![30]).not.toHaveProperty('previous_id');
    expect(first.contents![30]).not.toHaveProperty('next_id');
    expect((await text.answer(request({ kind: 'contents' }, undefined, first.next))).contents?.[0]?.chapter_number).toBe(81);
    const around = request({ kind: 'contents', around: 'current' }, index.chapters[75]!.start);
    around.snapshot.start = index.chapters[59]!.start;
    const local = (await text.answer(around)).contents!;
    expect([local[0]!.chapter_number, local.at(-1)!.chapter_number]).toEqual([35, 75]);
    expect((await text.answer({ ...around, query: { kind: 'contents', mode: 'volumes' } })).volumes).toEqual([
      expect.objectContaining({ volume_title: '第一卷', volume_number: 1, chapter_count: 60, first_chapter_id: index.chapters[0]!.chapter_id,
        first_title: '第1章', last_title: '第60章', start_chapter_number: 1, end_chapter_number: 60 }),
      expect.objectContaining({ volume_title: '第二卷', chapter_count: 15, last_title: '第75章' }),
    ]);
  });

  it('expands current windows to paragraphs, applies zero extension and reads a bounded progress window', async () => {
    const paragraphs = Array.from({ length: 120 }, (_, i) => '<p>' + ('段' + i).padEnd(98, '甲') + '</p>');
    const { text, index } = await reader({ a: paragraphs.join('') });
    const input = request({ kind: 'near', before: 3, after: 2, before_chars: 3500, after_chars: 900 }, point(0, 6610));
    input.snapshot.start = point(0, 6010); input.snapshot.end = point(0, 6018);
    const expanded = (await text.answer(input)).chapters![0]!;
    expect(expanded.range!.start.offset).toBe(2600);
    expect(expanded.range!.end.offset).toBeLessThanOrEqual(6610);
    const exact = await text.answer({ ...input, query: { kind: 'near', before: 3, after: 2, before_chars: 0, after_chars: 0 } });
    expect(exact.chapters![0]!.range).toEqual({ start: point(0, 6010), end: point(0, 6018) });
    const middle = await text.answer(request({ kind: 'progress', progress: 0.5 }));
    expect(middle.chapters![0]!.text).toContain('段60');
    expect(middle.chapters![0]!.text!.length).toBeGreaterThan(3700);
    expect(middle.chapters![0]!.text!.length).toBeLessThanOrEqual(4000);
    expect(middle.chapters![0]!.progress).toMatch(/^\d+\.\d% -> \d+\.\d%$/);
    expect((await text.answer({ ...input, query: { kind: 'progress', progress: 0.9 } })).stopReason).toBe('spoiler_limit');
    expect((await text.answer(request({ kind: 'progress', progress: 1 }))).chapters![0]!.range!.end.offset).toBe(index.totalChars);
  });

  it('normalizes formatting across Unicode budget cuts without losing words, internal spaces, or raw offsets', async () => {
    const raw = '   甲  乙\u200b\n\n\n    🙂\u2060    商站水印\ufeff\n   终';
    const { text, index } = await reader({ a: '<p>' + raw + '</p>' });
    const query = { kind: 'chapter' as const, chapter_id: index.chapters[0]!.chapter_id };
    let joined = '', cursor: BookPoint | undefined;
    do {
      const batch = await text.answer(request(query, undefined, cursor, 3));
      const body = batch.chapters!.map(ch => ch.text).join('');
      expect([...body].length).toBeLessThanOrEqual(3);
      joined += body;
      if (batch.next) expect(batch.next.offset).toBeGreaterThan(cursor?.offset ?? 0);
      cursor = batch.next;
    } while (cursor);
    expect(joined).toBe('甲  乙\n\n🙂    商站水印\n终');
    const sample = await text.answer(request({ ...query, max_chars: 4 }));
    expect(sample.chapters![0]!.text).toBe('甲  乙');
    expect(sample.stopReason).toBe('max_chars');
    expect(sample.next).toBeUndefined();
  });

  it('searches NFKC aliases in source order with original Unicode snippets, progress and three scopes', async () => {
    const { text, index } = await reader({
      a: '<h1>第1章</h1><p>🙂ＡＢＣ 星e\u0301 ﬃ玉簪</p><h2>第2章</h2><p>旧玉簪 新玉簪 截断秘密</p>',
      b: '<h1>第3章</h1><p>未来的玉簪</p>',
    });
    const input = request({ kind: 'search', query: ['abc', 'É', 'ffi', '玉簪'], context_chars: 0 }, point(0, index.sections[0]!.length - 3));
    const raw = (await text.load(0))!.body.text;
    input.snapshot.start = point(0, raw.indexOf('新玉簪')); input.snapshot.end = point(0, raw.indexOf('新玉簪') + 1);
    const all = await text.answer(input);
    expect(all.matches?.map(match => match.snippet)).toEqual(['ＡＢＣ', 'e\u0301', 'ﬃ', '玉簪', '玉簪', '玉簪']);
    expect(all.total_matches).toBe(6);
    expect(all.matches?.at(-1)).toMatchObject({ chapter_id: index.chapters[1]!.chapter_id, chapter_number: 2, progress: expect.stringMatching(/%$/) });
    expect(all.truncated_by_spoiler).toBe(true);
    const current = await text.answer({ ...input, query: { kind: 'search', query: '玉簪', scope: 'current_chapter', context_chars: 999 } });
    expect(current.matches?.map(match => match.chapter_number)).toEqual([2, 2]);
    expect(JSON.stringify(current)).not.toMatch(/秘密|未来|第1章/);
    const before = await text.answer({ ...input, query: { kind: 'search', query: '玉簪', scope: 'before_current' } });
    expect(before.matches?.map(match => match.chapter_number)).toEqual([1, 2]);
    expect(JSON.stringify(before)).not.toContain('新玉簪');
    const hidden = await text.answer({ ...input, query: { kind: 'search', query: ['断秘密', '未来'] } });
    expect(hidden).toMatchObject({ matches: [], total_matches: 0, returned_matches: 0 });
  });

  it('stops opening files at the match cap, reuses plain text, and evicts least recently used sections', async () => {
    const docs = Object.fromEntries(Array.from({ length: 26 }, (_, i) => ['s' + i,
      '<h2>第' + (i + 1) + '章</h2><p>' + '玉'.repeat(25) + '</p>']));
    const { text, book } = await reader(docs);
    const loads = book.sections.map(section => vi.spyOn(section, 'createDocument'));
    const query = { kind: 'search' as const, query: '玉', max_matches: 99, context_chars: 0 };
    expect(await text.answer(request(query))).toMatchObject({ returned_matches: 20, total_matches: 20, match_limit_reached: true });
    expect(loads.slice(1).every(spy => !spy.mock.calls.length)).toBe(true);
    await text.answer(request(query));
    expect(loads[0]).toHaveBeenCalledTimes(1);
    await text.answer(request({ kind: 'search', query: '全书没有的词' }));
    expect(loads.at(-1)).toHaveBeenCalledOnce();
    await text.answer(request(query));
    expect(loads[0]).toHaveBeenCalledTimes(2);
  });

  it('honors cancellation between sections, including while a document is loading', async () => {
    const { text, book } = await reader({ a: '<p>开篇</p>', b: '<p>乙</p>', c: '<p>丙</p>' });
    const abort = new AbortController();
    const original = book.sections[0]!.createDocument;
    const load = vi.spyOn(book.sections[0]!, 'createDocument').mockImplementation(async () => {
      const doc = await original(); abort.abort(); return doc;
    });
    const later = vi.spyOn(book.sections[1]!, 'createDocument');
    const input = request({ kind: 'search', query: '无' });
    await expect(text.answer(input, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(text.answer(input, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(load).toHaveBeenCalledOnce(); expect(later).not.toHaveBeenCalled();
  });

  it('matches across scan chunks and interrupts a pending slow section load', async () => {
    const { text, book } = await reader({ a: '<p>' + '甲'.repeat(32767) + 'Ｋ字🙂结束</p>', b: '<p>尾</p>' });
    const match = await text.answer(request({ kind: 'search', query: 'k字🙂', context_chars: 0 }));
    expect(match.matches?.map(item => item.snippet)).toEqual(['Ｋ字🙂']);
    let loading!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { loading = resolve; });
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const original = book.sections[0]!.createDocument;
    book.sections[0]!.createDocument = async () => { loading(); await delayed; return original(); };
    const controller = new AbortController();
    const pending = createBookText(book, 'slow').answer(request({ kind: 'search', query: '无' }), controller.signal);
    await started; controller.abort();
    try { await expect(pending).rejects.toMatchObject({ name: 'AbortError' }); }
    finally { release(); }
  });

  it('reads past a newly damaged section, accounting for the skipped interval separately', async () => {
    const { text, book } = await reader({ a: '<h1>第1章</h1><p>头</p>', b: '<p>坏文件</p>', c: '<p>尾</p>' });
    book.sections[1]!.createDocument = async () => { throw new Error('missing spine file'); };
    const result = await text.answer(request({ kind: 'segments', ranges: [{ start: point(0), end: point(2, 1) }] }));
    expect(result.chapters?.[0]?.text).toBe('第1章\n\n头\n\n尾');
    expect(result.skippedRanges).toEqual([{ start: point(1), end: point(2) }]);
    expect(result.deliveredRanges).toEqual([{ start: point(0), end: point(1) }, { start: point(2), end: point(2, 1) }]);
    expect(result.warnings).toContain('部分页面文件损坏已跳过');
    expect(result.stopReason).toBe('completed');
  });

  it('validates coverage and caches an index that can reopen without re-parsing the entire book', async () => {
    const docs = { 'a.xhtml': '<h1>第一章</h1><p>' + prose + '</p>', 'b.xhtml': '<p>续文</p>' };
    const store = new Map<string, string>();
    const fs = { readFile: async (path: string) => { if (!store.has(path)) throw new Error('missing'); return store.get(path)!; },
      writeFile: async (path: string, _base: unknown, data: unknown) => { store.set(path, String(data)); }, createDir: async () => {} };
    const first = documentBook(docs);
    const index = await prepareNovelIndex(fs as Parameters<typeof prepareNovelIndex>[0], first, 'persistent-book');
    assert.isDefined(index);
    const second = documentBook(docs);
    second.sections.forEach((section) => { section.createDocument = async () => { throw new Error('should use cache'); }; });
    expect(await prepareNovelIndex(fs as Parameters<typeof prepareNovelIndex>[0], second, 'persistent-book')).toEqual(JSON.parse(JSON.stringify(index)));
    const damaged = structuredClone(index);
    damaged.chapters[0]!.start.offset = 1;
    expect(validNovelIndex(damaged, first, 'persistent-book')).toBe(false);
    const all = await Promise.all(first.sections.map(async (section) => extractBookText(await section.createDocument()).text));
    expect(index.sections.reduce((sum, section) => sum + section.length, 0)).toBe(all.join('').length);
  });

  it('lists cached chapters without opening body files and reads only the requested chapter file', async () => {
    const { book, index } = await reader({ 'a.xhtml': '<h1>第一章</h1><p>' + prose + '</p>',
      'b.xhtml': '<h1>第二章</h1><p>' + prose + '</p>' });
    const loaded: number[] = [];
    book.sections.forEach((section, i) => {
      const original = section.createDocument;
      section.createDocument = async () => { loaded.push(i); return original(); };
    });
    const text = createBookText(book, index.bookHash);
    installNovelNavigation(book);
    expect(loaded).toEqual([]);
    await text.answer(request({ kind: 'contents' }));
    await text.answer(request({ kind: 'contents', query: '第二章' }));
    expect(loaded).toEqual([]);
    await text.answer(request({ kind: 'chapter', chapter_id: index.chapters[0]!.chapter_id }));
    expect(loaded).toEqual([0]);
  });

  it('carries book locations into the canonical TOC instead of displaying file ordinals as pages', async () => {
    const { book, index } = await reader({ 'a.xhtml': '<h1>第一章</h1><p>' + prose + '</p>',
      'b.xhtml': '<h1>第二章</h1><p>' + prose + '</p><h1>第三章</h1><p>' + prose + '</p>' });
    book.sections[0]!.size = 60_000;
    book.sections[1]!.size = 120_000;
    installNovelNavigation(book);
    expect(book.toc?.[1]?.location?.current).toBe(40);
    expect(book.toc?.[2]?.location?.current).toBeGreaterThan(40);
    expect(book.toc?.map((entry) => entry.cfi)).toEqual(index.chapters.map((chapter) => chapter.cfi));
  });

  it.each([[1000, 12], [768 * 1024, 5]])('preloads %i-byte sections within both budgets in spine order', async (size, expectedPeak) => {
    const docs = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`${i}.xhtml`, `<h1>第${i + 1}章</h1><p>正文。</p>`]));
    const book = documentBook(docs);
    let active = 0;
    let peak = 0;
    const finished: number[] = [];
    book.sections.forEach((section, i) => {
      section.size = size;
      const original = section.createDocument;
      section.createDocument = async () => {
        active++; peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, i ? 1 : 25));
        finished.push(i); active--;
        return original();
      };
    });
    const progress: number[] = [];
    const index = await buildNovelIndex(book, 'parallel-book', (done) => progress.push(done));
    expect(peak).toBe(expectedPeak);
    expect(finished[0]).not.toBe(0);
    expect(index).toEqual(await buildNovelIndex(documentBook(docs), 'parallel-book'));
    expect(progress).toEqual(Array.from({ length: 16 }, (_, i) => i));
  });

  it.each([0, 3 * 1024 * 1024])('limits read-ahead for unknown or large section sizes (%i)', async (size) => {
    const book = documentBook({ 'a.xhtml': '<h1>第一章</h1><p>甲</p>', 'b.xhtml': '<h1>第二章</h1><p>乙</p>' });
    let active = 0;
    let peak = 0;
    book.sections.forEach((section) => {
      section.size = size;
      const original = section.createDocument;
      section.createDocument = async () => {
        active++; peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--; return original();
      };
    });
    await buildNovelIndex(book, 'large-sections');
    expect(peak).toBe(1);
  });
});
