const digits = '零一二三四五六七八九';
const aliases: Record<string, string> = {
  〇: '零', 两: '二', 兩: '二', 壹: '一', 贰: '二', 貳: '二', 叁: '三', 叄: '三', 參: '三', 肆: '四',
  伍: '五', 陆: '六', 陸: '六', 柒: '七', 捌: '八', 玖: '九', 拾: '十', 佰: '百', 仟: '千', 萬: '万',
  廿: '二十', 卅: '三十', 卌: '四十',
};
const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
const roman: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
const cjk = digits + '十百千万' + Object.keys(aliases).join('');
const numerals = '0-9０-９' + cjk;
const spacing = '[ \\t　\\u200b-\\u200d\\u2060\\ufeff]';
const gap = spacing + '*';
const cnNumber = `[${numerals}](?:${gap}[${numerals}])*`;
const chapterUnit = '[章回节節篇话話讲講幕集折]';
const chapterWord = '(?:chapter|ch|episode|ep|part|section|act)';
const volumeWord = '(?:volume|vol|book|part)';
const enNumber = '(?:[0-9０-９]+|[ivxlcdm]+)(?![a-z0-9])';
const enGap = `\\.?${gap}`;
const preface = '(?:序章|楔子|前言|简介|引言|序言|总论|概论|后记|番外篇?|外传|prologue\\b|epilogue\\b|introduction\\b|foreword\\b|preface\\b|afterword\\b)';
const cnChapter = `第${gap}(${cnNumber})${gap}(${chapterUnit})`;
const enChapter = `${chapterWord}${enGap}(${enNumber})`;
const extraChapter = `番外(?:篇)?${gap}(?:第${gap})?(${cnNumber})`;
const chapterPrefix = new RegExp(`^(?:${cnChapter}|${enChapter}|${extraChapter})`, 'i');
const chapterWithinVolume = new RegExp(`(?:${cnChapter}|\\b${enChapter}|${extraChapter})`, 'i');
const volumePrefix = new RegExp(
  `^(?:第?${gap}(${cnNumber})${gap}[卷部本册冊]|[卷部册冊]${gap}(${cnNumber})|${volumeWord}${enGap}(${enNumber}))`, 'i');
const minorUnit = /^[节節篇话話讲講幕集折]$/;
const namedPreface = new RegExp('^' + preface, 'i');
const ordinal = new RegExp(`^(\\d{1,4}|[${cjk}]+)(?:[ \\t]+|[.．、:：\\-][ \\t]*)(?=[^\\d\\s])`);
const partSuffix = new RegExp(`[（(]${gap}(上|中|下|[续續]|[${numerals}]+)(?:${gap}[/／]${gap}[${numerals}]+)?${gap}[)）]$`);
const namedParts: Record<string, number> = { 上: 1, 中: 2, 下: 3, 续: 2, 續: 2 };
const zeroWidth = /[\u200b-\u200d\u2060\ufeff]/g;
const unusualTypography = /[\u200b-\u200d\u2060\ufeff\u2160-\u217f\uff21-\uff3a\uff41-\uff5a]/;
const decoration = '[☆★◇◆●○、·•※#【】]';
const platform = '(?:最新章[节節]|正文|VIP(?:卷)?(?![a-z]))[:：]?';
const prefix = `(?:${decoration}|${platform}|《[^》\\n]{1,80}》(?=.)|${spacing})+`;
const leading = new RegExp('^' + prefix, 'i');

export function originalNumber(value: string): number | undefined {
  const text = value.normalize('NFKC').replace(/\s/g, '').replace(/[^\x00-\x7f]/g, char => aliases[char] ?? char);
  let number: number;
  if (/^\d+$/.test(text)) number = Number(text);
  else if (/^[ivxlcdm]+$/i.test(text)) {
    const letters = text.toLowerCase();
    number = 0;
    for (let i = 0; i < letters.length; i++) {
      const n = roman[letters[i]!]!;
      number += n < (roman[letters[i + 1]!] ?? 0) ? -n : n;
    }
  } else {
    if (!/^[零一二三四五六七八九十百千万]+$/.test(text)) return undefined;
    let total = 0, part = 0, digit = 0;
    for (const char of text) {
      const unit = units[char];
      if (unit === 10000) { total += (part + digit || 1) * unit; part = digit = 0; }
      else if (unit) { part += (digit || 1) * unit; digit = 0; }
      else digit = digit * 10 + digits.indexOf(char);
    }
    number = total + part + digit;
  }
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/** Normalizes display metadata only. Keep typography within the author's title. */
export function cleanNovelTitle(value: string) {
  return value.replace(zeroWidth, '').replace(/\s+/g, ' ').trim()
    .replace(/【([0-9０-９]{1,4})】/g, '$1、').replace(leading, '')
    .replace(/[【】]/g, '').replace(/[☆★◇◆●○※]+$/, '').trim();
}

export function ordinalHeadingOf(title: string) {
  const match = ordinal.exec(title.normalize('NFKC'));
  if (!match || /[。！？!?；;]/.test(title)) return undefined;
  const number = originalNumber(match[1]!);
  return number ? { pattern: /^\d/.test(match[1]!) ? 'arabic' : 'chinese', number } : undefined;
}

export function parseHeadingStructure(value: string) {
  const cleanTitle = cleanNovelTitle(value);
  const normalized = cleanTitle.normalize('NFKC');
  const volume = volumePrefix.exec(normalized);
  // "Part II" can name a chapter or a TOC group. Its children provide that context.
  const partVolume = !!volume && /^part/i.test(volume[0]);
  const afterVolume = volume ? normalized.slice(volume[0].length) : '';
  const inner = volume && chapterWithinVolume.exec(afterVolume);
  const chapter = inner || ((!volume || partVolume) ? chapterPrefix.exec(normalized) : null);
  const volumeTitle = volume && (inner || !partVolume)
    ? (inner ? normalized.slice(0, volume[0].length + inner.index).replace(/[\s·:：\-—]+$/, '') : cleanTitle)
    : undefined;
  const rawChapter = chapter?.[1] ?? chapter?.[3] ?? chapter?.[4];
  const rawVolume = volume?.[1] ?? volume?.[2] ?? volume?.[3];
  const part = partSuffix.exec(normalized)?.[1];
  return {
    cleanTitle, volumeTitle, volumeNumber: rawVolume ? originalNumber(rawVolume) : undefined,
    chapterNumber: rawChapter ? originalNumber(rawChapter) : undefined,
    partIndex: part ? namedParts[part] ?? originalNumber(part) : undefined,
    chapterHeading: !!chapter || namedPreface.test(normalized),
    majorHeading: !!chapter && !minorUnit.test(chapter[2] ?? '') && !/^section/i.test(chapter[0]),
  };
}

export const chapterNumberOf = (title: string) => parseHeadingStructure(title).chapterNumber;
export const volumeNumberOf = (title: string) => parseHeadingStructure(title).volumeNumber;

export function volumeMatches(actual: string | undefined, requested: string | undefined): boolean {
  if (!requested) return true;
  if (!actual) return false;
  const normalize = (text: string) => cleanNovelTitle(text).normalize('NFKC').toLowerCase();
  const wanted = normalize(requested);
  const stored = normalize(actual);
  if (stored.replace(/\s/g, '') === wanted.replace(/\s/g, '')) return true;
  const volume = volumePrefix.exec(stored);
  if (volume && stored.slice(volume[0].length).replace(/^[\s·:：\-—]+/, '') === wanted) return true;
  const prefix = volumePrefix.exec(wanted);
  const number = prefix?.[0] === wanted ? volumeNumberOf(wanted) : originalNumber(wanted);
  return number !== undefined && volumeNumberOf(actual) === number;
}

const prosePrefix = new RegExp(`^第${gap}${cnNumber}${gap}[篇节節讲講话話]`);
export const isProseHeading = (title: string) => /[。；;]/.test(title) && prosePrefix.test(cleanNovelTitle(title));

/** Preserve the original (possibly decorated) heading in the generated XHTML. */
export function splitMixedHeading(value: string) {
  if (!/[。！？!?]/.test(value) || !parseHeadingStructure(value).majorHeading) return undefined;
  // Require a subtitle after the chapter marker. Spaces in a crawler prefix or a
  // volume name are not the missing newline.
  for (const space of value.matchAll(/[ \t　]+/g)) {
    const body = value.slice(space.index + space[0].length);
    if (!/^.{8,}[。！？!?]/.test(body)) break;
    const title = value.slice(0, space.index);
    const parsed = parseHeadingStructure(title);
    if (!parsed.majorHeading) continue;
    const chapterTitle = parsed.cleanTitle.normalize('NFKC').slice(parsed.volumeTitle?.length ?? 0).trim();
    const marker = chapterWithinVolume.exec(chapterTitle);
    if (marker && chapterTitle.slice(marker.index + marker[0].length).trim()) return { title, body };
  }
  return undefined;
}

// Capture a full line with exactly one capture group so TXT split() keeps the original text.
// Measure words require a separator; e.g. 第一本书 and 第一封信 are sentences.
export function chapterLineRegexps(language: string): RegExp[] {
  const lineStart = `^((?:${prefix})?`;
  const label = `第${gap}${cnNumber}${gap}${chapterUnit}|${chapterWord}${enGap}${enNumber}|${preface}`;
  const volume = `(?:第?${gap}${cnNumber}${gap}[卷部本册冊封]|[卷部册冊]${gap}${cnNumber})(?=[ \\t　:：、（(】]|$)|${volumeWord}${enGap}${enNumber}`;
  const mixedLine = '[ \\t　]+\\S{1,60}[ \\t　]+[^\\r\\n]{8,}[。！？!?][^\\r\\n]*';
  const explicit = new RegExp(`${lineStart}(?:${label}|${volume})(?:[^\\r\\n]{0,100}|${mixedLine}))[ \\t　]*$`, 'gimu');
  const numbered = language === 'zh'
    ? `(?:【[0-9０-９]{1,4}】|(?:[0-9０-９]{1,4}|[${cjk}]+)[ \\t　.．、:：\\-])[^\\r\\n]{1,80}|\\d{1,4}`
    : '\\d+\\.\\d+(?:\\.\\d+)* ?[A-Z][^\\r\\n]{0,80}|\\d+[A-Z][^\\r\\n]{0,80}';
  return [explicit, new RegExp(`^[ \\t　]*(${numbered})[ \\t　]*$`, 'gmu')];
}

/** Match normalized lines while slicing the unchanged TXT for the EPUB body. */
export function splitChapterLines(segment: string, regex: RegExp): string[] {
  if (!unusualTypography.test(segment)) return segment.split(regex);
  const parts: string[] = [];
  let from = 0;
  for (const match of segment.matchAll(/[^\n]+/g)) {
    const line = match[0];
    regex.lastIndex = 0;
    const normalized = unusualTypography.test(line) ? line.replace(zeroWidth, '').normalize('NFKC') : line;
    if (regex.test(normalized)) {
      parts.push(segment.slice(from, match.index), line);
      from = match.index + line.length;
    }
  }
  parts.push(segment.slice(from));
  return parts;
}
