import { File as StreamingFile } from 'node:buffer';
import { md5 } from 'js-md5';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DocumentLoader, type BookDoc } from '@/libs/document';
import { buildNovelIndex, prepareNovelIndex, validNovelIndex } from '@/services/novel/novelIndex';
import { fingerprintText } from '@/services/novel/sectionIndex';
import { TxtToEpubConverter } from '@/utils/txt';

afterEach(() => vi.restoreAllMocks());

const hash = 'same-original-file';
const fixture = [
  '目录', '第一章 玉簪', '第二章 稗草', '第三章 出发', '正文开始',
  '第一卷 风起', '☆、正文 第1章 玉簪 哪怕仍然心存疑虑，也不能否认这是一个有意思的人。',
  '山路蜿蜒。', '原样保留 &lt; <a> "字" & 表情🙂。', '★、第2章 稗草（上）', '清\u0000晨。',
  '★、第2章 稗草（下）', '黄昏。', '第二卷 山海 第1章 雨夜', '夜深。', 'Ch. II 晴空', '天晴。',
].join('\n');

describe('TXT index built during conversion', () => {
  it('builds the identical v3 index from imported metadata and actual archived XHTML', async () => {
    const file = new File([fixture], '山海.txt', { type: 'text/plain' });
    const { book } = await new DocumentLoader(file).open();
    const metadata = book.precomputedNovelSections!;
    expect(metadata.map(s => s.href)).toEqual(book.sections.map(s => s.href ?? s.id));
    delete book.precomputedNovelSections;
    const dom = await buildNovelIndex(book, hash);
    expect(dom.chapters.some(c => c.issues.includes('printed_contents'))).toBe(true);
    expect(dom.chapters.some(c => c.issues.includes('mixed_heading_body'))).toBe(true);
    expect(dom.chapters.find(c => c.issues.includes('mixed_heading_body'))?.title).toBe('第1章 玉簪');
    expect(dom.chapters.filter(c => c.part_index).map(c => [c.chapter_number, c.part_index])).toEqual([[2, 1], [2, 3]]);
    expect(dom.bookStructure).toBe('multi_volume');
    expect(dom.chapters.filter(c => c.source !== 'fallback').every(c => c.cfi)).toBe(true);
    book.precomputedNovelSections = structuredClone(metadata);
    const inflate = vi.fn(async (): Promise<Document> => { throw new Error('unexpected spine read'); });
    book.sections.forEach(section => { section.createDocument = inflate; });
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const direct = await buildNovelIndex(book, hash);
    expect(direct).toStrictEqual(dom);
    expect(inflate).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expect(book.precomputedNovelSections).toBeUndefined();
  });

  it('preserves nonzero paragraph CFIs for authored boundaries found inside a generated TXT section', async () => {
    const source = ['雨夜之前。', '001 Dawn', '远处传来脚步。', '002 Noon', '旅人走出了山谷。', '003 Dusk', '灯火亮了。'].join('\n');
    const converted = await new TxtToEpubConverter().convert({ file: new File([source], 'day.txt'), language: 'en', prefetchText: true });
    const { book } = await new DocumentLoader(converted.file).open();
    const standard = await buildNovelIndex(book, hash);
    expect(standard.chapters.slice(1).map(c => c.chapter_number)).toEqual([1, 2, 3]);
    expect(standard.chapters.slice(1).every(c => c.start.section === 0 && c.start.offset > 0 && c.cfi)).toBe(true);
    book.precomputedNovelSections = converted.precomputedSections;
    const read = vi.spyOn(book.sections[0]!, 'createDocument');
    expect(await buildNovelIndex(book, hash)).toStrictEqual(standard);
    expect(read).not.toHaveBeenCalled();
  });

  it('discards mismatched metadata and silently replaces a v2 cache', async () => {
    const { book } = await new DocumentLoader(new File([fixture], 'fixture.txt')).open();
    const metadata = book.precomputedNovelSections!;
    book.precomputedNovelSections = [...metadata].reverse();
    const read = vi.spyOn(book.sections[0]!, 'createDocument');
    const fs = { readFile: async () => '{"version":2}', createDir: vi.fn(), writeFile: vi.fn() };
    const index = (await prepareNovelIndex(fs, book, hash))!;
    expect(read).toHaveBeenCalledOnce();
    expect(index.version).toBe(3);
    expect(fs.writeFile).toHaveBeenCalledOnce();
    expect(book.precomputedNovelSections).toBeUndefined();
    expect(validNovelIndex({ ...index, totalChars: index.totalChars + 1 }, book, hash)).toBe(false);
    expect(validNovelIndex({ ...index, bookStructure: 'unsectioned' }, book, hash)).toBe(false);
    const damaged = structuredClone(index);
    damaged.sections[1]!.start++;
    expect(validNovelIndex(damaged, book, hash)).toBe(false);
    const numbered = structuredClone(index);
    numbered.chapters.find(c => c.chapter_number)!.part_index = -1;
    expect(validNovelIndex(numbered, book, hash)).toBe(false);
    book.precomputedNovelSections = metadata;
    expect(await prepareNovelIndex(fs, book, hash)).toBe(index);
    expect(book.precomputedNovelSections).toBeUndefined();
    delete book.novelIndex;
    book.precomputedNovelSections = metadata;
    await prepareNovelIndex({ ...fs, readFile: async () => JSON.stringify(index) }, book, hash);
    expect(book.precomputedNovelSections).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
  });

  it('indexes all 1000 chapters beyond the old XHTML prefetch budget', async () => {
    const count = 1000;
    const line = '江舟过峡，山路仍长。'.repeat(370);
    const source = Array.from({ length: count }, (_, i) => `第${i + 1}章 远行\n${line}\n${line}\n`).join('');
    // jsdom's File lacks stream(); use the real streaming File for the large-input path.
    const file = new StreamingFile([source], '长篇.txt') as unknown as File;
    expect(file.size).toBeGreaterThan(20 * 1024 * 1024);
    const start = performance.now();
    const converted = await new TxtToEpubConverter().convert({ file, language: 'zh', prefetchText: true });
    const convertedAt = performance.now();
    const metadata = converted.precomputedSections!;
    expect(metadata).toHaveLength(count);
    expect(JSON.stringify(metadata).length).toBeLessThan(file.size / 10);
    const { book } = await new DocumentLoader(converted.file).open();
    expect(book.sections).toHaveLength(count);
    const openedAt = performance.now();
    const standard = await buildNovelIndex(book, hash);
    const standardMs = performance.now() - openedAt;
    const create = vi.fn<BookDoc['sections'][number]['createDocument']>();
    book.sections.forEach(section => { section.createDocument = create; });
    book.precomputedNovelSections = metadata;
    const parser = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const directAt = performance.now();
    const direct = await buildNovelIndex(book, hash);
    const directMs = performance.now() - directAt;
    expect(create).not.toHaveBeenCalled();
    expect(parser).not.toHaveBeenCalled();
    expect(direct.chapters).toHaveLength(count);
    expect(direct.chapters.at(-1)?.chapter_number).toBe(count);
    expect(direct).toStrictEqual(standard);
    expect(directMs).toBeLessThan(standardMs);
    console.info(`TXT benchmark: ${file.size} bytes, ${count} chapters; convert ${(convertedAt - start).toFixed(1)} ms, DOM index ${standardMs.toFixed(1)} ms, precomputed index ${directMs.toFixed(1)} ms`);
    // Compare the browser's pure-JS MD5 implementation on the same original UTF-16 string.
    const hashAt = performance.now();
    const fingerprint = fingerprintText(source);
    const fingerprintMs = performance.now() - hashAt;
    const md5At = performance.now();
    const oldDigest = md5.create().update(source).hex();
    const md5Ms = performance.now() - md5At;
    expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(fingerprint).not.toBe(oldDigest);
    expect(fingerprintMs).toBeLessThan(md5Ms);
    console.info(`Fingerprint benchmark: JS MD5 ${md5Ms.toFixed(1)} ms, v3 fingerprint ${fingerprintMs.toFixed(1)} ms`);
  }, 60_000);
});
