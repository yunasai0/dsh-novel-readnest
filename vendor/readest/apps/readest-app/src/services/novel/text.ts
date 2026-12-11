const ignored = new Set(['script', 'style', 'head', 'template', 'rt', 'rp']);
const blocks = new Set(['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'section', 'article', 'td', 'body']);
const headingBlock = /^(?:h[1-6]|p)$/;
export const comparable = (text: string) => text.replace(/\s+/g, ' ').trim();

export interface HeadingBlock {
  tagName: string;
  text: string;
  offset: number;
  blockIndex: number;
  excluded: boolean;
}

interface IndexNodes {
  blocks: HeadingBlock[];
  ids: Map<string, number>;
  names: Map<string, number>;
}

interface Frame {
  next: ChildNode | null;
  group: Element;
  hidden: boolean;
  nav: boolean;
  heading?: HeadingBlock;
}

function* extract(doc: Document, index?: IndexNodes) {
  const spans: { node: Text; start: number; end: number }[] = [];
  const paragraphs: { start: number; end: number }[] = [];
  const parts: string[] = [];
  let length = 0;
  let paragraphGroup: Element | null = null;
  const stack: Frame[] = [];

  function enter(el: Element, parent?: Frame) {
    const tag = el.localName.toLowerCase();
    const hidden = !!parent?.hidden || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true';
    if (ignored.has(tag) || el.hasAttribute('cfi-inert') || (hidden && !index)) return;
    const nav = !!parent?.nav || tag === 'nav';
    if (index) {
      // A DOM point before an element maps to the next accepted span, including across empty elements.
      if (el.id && !index.ids.has(el.id)) index.ids.set(el.id, spans.length);
      const name = el.getAttribute('name');
      if (name && !index.names.has(name)) index.names.set(name, spans.length);
    }
    if (tag === 'br') {
      if (!hidden) paragraphGroup = null;
      return;
    }
    let heading = parent?.hidden === hidden ? parent.heading : undefined;
    if (index && headingBlock.test(tag)) {
      heading = { tagName: tag, text: '', offset: spans.length, blockIndex: index.blocks.length, excluded: nav || hidden };
      index.blocks.push(heading);
    }
    stack.push({ next: el.firstChild, group: blocks.has(tag) ? el : parent?.group ?? el, hidden, nav, heading });
  }

  if (doc.body) {
    const root = doc.body.parentElement;
    if (!root?.hasAttribute('cfi-inert')) enter(doc.body, {
      next: null, group: doc.body, nav: false,
      hidden: !!root?.hasAttribute('hidden') || root?.getAttribute('aria-hidden') === 'true',
    });
  }
  let visited = 0;
  while (stack.length) {
    if (index && ++visited % 512 === 0) yield;
    const frame = stack[stack.length - 1]!;
    const child = frame.next;
    if (!child) {
      stack.pop();
      const parent = stack.at(-1);
      if (frame.heading && parent?.heading && parent.heading !== frame.heading && parent.hidden === frame.hidden) {
        parent.heading.text += frame.heading.text;
      }
      continue;
    }
    frame.next = child.nextSibling;
    if (child.nodeType === 1) { enter(child as Element, frame); continue; }
    if (child.nodeType !== 3 && child.nodeType !== 4) continue;
    const node = child as Text;
    if (frame.heading) frame.heading.text += node.data;
    if (frame.hidden) continue;
    if (paragraphGroup !== frame.group) {
      if (!node.data.trim()) continue;
      if (length) { parts.push('\n\n'); length += 2; }
      paragraphGroup = frame.group;
      paragraphs.push({ start: length, end: length });
    }
    parts.push(node.data);
    spans.push({ node, start: length, end: length + node.length });
    length += node.length;
    paragraphs[paragraphs.length - 1]!.end = length;
  }
  return { text: parts.join(''), paragraphs, spans };
}

export function extractBookText(doc: Document) {
  return finish(extract(doc));
}

function finish<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* sectionIndexSteps(doc: Document) {
  const index: IndexNodes = { blocks: [], ids: new Map(), names: new Map() };
  const body = yield* extract(doc, index);
  const offsetAt = (span: number) => body.spans[span]?.start ?? body.text.length;
  for (const block of index.blocks) block.offset = offsetAt(block.offset);
  function anchorOffset(id: string, name: string) {
    const span = index.ids.get(id) ?? index.names.get(name);
    return span === undefined ? undefined : offsetAt(span);
  }
  return { ...body, blocks: index.blocks, anchorOffset };
}

export function extractSectionForIndex(doc: Document) {
  return finish(sectionIndexSteps(doc));
}

export type SectionText = ReturnType<typeof extractBookText>;

export function textOffset(range: Range, book: SectionText, end: boolean) {
  const container = end ? range.endContainer : range.startContainer;
  const offset = end ? range.endOffset : range.startOffset;
  const spans = book.spans;
  let first = 0, last = spans.length;
  let point: Range | undefined;
  while (first < last) {
    const middle = (first + last) >>> 1;
    const span = spans[middle]!;
    if (span.node === container) return span.start + offset;
    if (!point) { point = range.cloneRange(); point.collapse(!end); }
    if (point.comparePoint(span.node, 0) >= 0) last = middle;
    else first = middle + 1;
  }
  return end ? spans[first - 1]?.end ?? 0 : spans[first]?.start ?? book.text.length;
}

export function paragraphAt(section: SectionText, offset: number) {
  let first = 0;
  let last = section.paragraphs.length;
  while (first < last) {
    const middle = (first + last) >>> 1;
    if (section.paragraphs[middle]!.end <= offset) first = middle + 1;
    else last = middle;
  }
  return Math.min(first, Math.max(0, section.paragraphs.length - 1));
}
