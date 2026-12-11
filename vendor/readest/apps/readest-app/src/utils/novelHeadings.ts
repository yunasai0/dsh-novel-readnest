export { chapterLineRegexps, cleanNovelTitle, isProseHeading, parseHeadingStructure, splitChapterLines, splitMixedHeading } from '@dsh-reader/chapter-numbers';

/** Normalize CRLF and lone CR, including a CR split across stream chunks. */
export function createNewlineNormalizer() {
  let carry = '';
  return (value: string, final = false) => {
    let text = carry + value;
    carry = !final && text.endsWith('\r') ? '\r' : '';
    if (carry) text = text.slice(0, -1);
    return text.replace(/\r\n?/g, '\n');
  };
}
