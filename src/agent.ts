import { defineTool, ToolArgsError, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools';
import type { BookBridge } from './book-bridge.js';
import { snapshotLabel, type NovelSession } from './reading-history.js';
import { assembleNovelPrompt } from './persona.js';
import { companionPreset, isChapterId, novelToolNames, type BookResult, type BookToolQuery, type NovelToolName } from './protocol.js';
import { novelError, directoryRecovery } from './novel-errors.js';
import { chapterNumberOf, originalNumber } from './chapter-numbers.js';
import type { ChapterQuery } from './protocol.js';
import { compareBookPoints, spoilerBoundaryOf } from './reading-progress.js';
import { installReadingToolPolicy, type ReadingToolPolicyContext } from './reading-tool-policy.js';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { ImageBlock } from '@deepseek-ai/dsh-llm';
import { imageSkillToolName, renderSkillImage } from './skill-image-runner.js';

export const name = 'novel-reader-agent';
export const inject = ['novelReader', 'tools', 'systemPrompt'];

type Agent = { session: NovelSession; ctx: { tools: { restrict(filter: { allow: string[] }): () => void } } };
type UserMessage = { source?: { kind?: string; rpcId?: string } };
type Step = { kind: 'reject' } | { kind: 'enter'; messages: UserMessage[] };
interface AgentContext {
  get?(name: 'attachments'): { saveImage(input: Awaited<ReturnType<typeof renderSkillImage>>): Promise<ImageBlock['attachment']> } | undefined;
  novelReader: BookBridge;
  tools: ReadingToolPolicyContext['tools'] & {
    register(definition: ReturnType<typeof defineTool>): () => void;
  };
  effect(activate: () => () => void): void;
  systemPrompt: NonNullable<ReadingToolPolicyContext['systemPrompt']> & {
    section(spec: { name: string; order: number; complete: boolean; interpolate: boolean;
      text(input: { agent?: Agent }): string }): () => void;
    suppressRuntimeContext(): () => void;
    context(spec: { name: string; order: number; required: boolean; interpolate: boolean;
      text(input: { agent?: Agent }): string }): () => void;
  };
  on(event: 'agent/pre-step', listener: (input: { agent: Agent; turn: number }, next: () => Promise<Step>) => Promise<Step>): () => void;
  on(event: 'session/event', listener: (session: NovelSession, event: { type: string; data: { turn?: number } }) => void): () => void;
  on(event: 'agent/created' | 'agent/disposed', listener: (input: { agent: Agent }) => void): () => void;
  on(event: 'agent-preset/selected', listener: (sessionId: string, preset: string) => void): () => void;
  on(...args: Parameters<ReadingToolPolicyContext['on']>): () => void;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const keysOnly = (args: Record<string, unknown>, keys: string[]) => Object.keys(args).every((key) => keys.includes(key));
const nonnegative = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const strings = (value: unknown) => typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
const chapterNumber = (value: unknown) => positive(value) ? value : typeof value === 'string'
  ? originalNumber(value) ?? chapterNumberOf(value) : undefined;
const stringList = { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } as const;
const numberOrTitle = { oneOf: [{ type: 'integer' }, { type: 'string' }] } as const;

function parseChapters(args: Record<string, unknown>): ChapterQuery | undefined {
  const { chapter_ids, start, end, volume, relative, relative_range, title_query, progress, max_chars } = args;
  if (max_chars !== undefined && !positive(max_chars)) return;
  const cap = max_chars === undefined ? {} : { max_chars };
  if (chapter_ids !== undefined && keysOnly(args, ['chapter_ids', 'max_chars'])) {
    const ids = strings(chapter_ids);
    if (ids.length && ids.every(isChapterId)) return { kind: 'ids', chapter_ids: [...new Set(ids)], ...cap };
  }
  if (start !== undefined && keysOnly(args, ['start', 'end', 'volume', 'max_chars'])) {
    const first = chapterNumber(start), last = end === undefined ? first : chapterNumber(end);
    if (first && last && last >= first && (volume === undefined || typeof volume === 'string' && volume.trim()))
      return { kind: 'numbers', start: first, end: last, ...(typeof volume === 'string' ? { volume: volume.trim() } : {}), ...cap };
  }
  if (Number.isSafeInteger(relative) && keysOnly(args, ['relative', 'max_chars']))
    return { kind: 'relative', from: Number(relative), to: Number(relative), ...cap };
  if (Array.isArray(relative_range) && relative_range.length === 2 && relative_range.every(Number.isSafeInteger) &&
    relative_range[0] <= relative_range[1] && keysOnly(args, ['relative_range', 'max_chars']))
    return { kind: 'relative', from: relative_range[0], to: relative_range[1], ...cap };
  if (typeof title_query === 'string' && title_query.trim() && keysOnly(args, ['title_query', 'max_chars']))
    return { kind: 'title', title_query: title_query.trim(), ...cap };
  if (typeof progress === 'number' && progress >= 0 && progress <= 1 && keysOnly(args, ['progress', 'max_chars']))
    return { kind: 'progress', progress, ...cap };
  return undefined;
}

function modelResult(result: BookResult & { source?: unknown }) {
  const { stopReason, nextCursor, chapters, candidates, source, sync, ...rest } = result;
  return JSON.parse(JSON.stringify({ ...rest,
    status: result.error && result.status !== 'ambiguous' && result.status !== 'not_found' ? 'error' : result.status,
    ...(sync ? { sync: { state: sync.state, has_gaps: sync.has_gaps } } : {}),
    ...(chapters ? { chapters: chapters.map(({ range: _range, ...chapter }) => chapter) } : {}),
    ...(candidates ? { candidates: candidates.map((chapter) => ({ ...chapter,
      read_call: { tool: 'read_chapters', arguments: { chapter_ids: chapter.chapter_id } } })) } : {}),
    ...(stopReason ? { stop_reason: stopReason } : {}), ...(nextCursor ? { next_cursor: nextCursor } : {}),
    ...(source ? { source } : {}),
  }));
}

export function apply(ctx: AgentContext) {
  const bridge = ctx.novelReader;
  const owned = new Set<ToolDefinition>();
  const scriptTool = defineTool({
    name: imageSkillToolName, description: '调用已绑定的生图脚本，返回图片附件。',
    parameters: { prompt: { type: 'string', required: true, description: '传给脚本的输入文本。' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        attachmentId: { type: 'string', required: true }, mediaType: { type: 'string', required: true },
        bytes: { type: 'integer', required: true }, width: { type: 'integer', required: true },
        height: { type: 'integer', required: true }, name: { type: 'string' },
      } },
      render: (_args, value) => [
        { type: 'text', text: '已生成图片。' },
        { type: 'image', attachment: value as ImageBlock['attachment'] },
      ],
    },
    async execute(args, { agent, signal }) {
      const id = agent?.session.id;
      const script = id && bridge.skill?.(id)?.script;
      const attachments = ctx.get?.('attachments');
      if (!id || !script || !bridge.book(id) || !attachments) throw new Error('当前书籍未绑定可执行的生图技能。');
      if (!keysOnly(args, ['prompt']) || typeof args['prompt'] !== 'string') throw new Error('只接受文字画面描述。');
      const result = await renderSkillImage(script, args['prompt'], signal);
      signal.throwIfAborted();
      if (bridge.skill?.(id)?.script?.id !== script.id) throw new Error('技能已停用或切换。');
      const { attachmentId, mediaType, bytes, width, height, name } = await attachments.saveImage(result);
      return { attachmentId, mediaType, bytes, width, height, ...(name ? { name } : {}) };
    },
  });
  ctx.tools.register(scriptTool);
  const restrictions = new Map<Agent, { tool?: ToolDefinition; dispose(): void }>();
  const selectedTool = (agent: Agent) => {
    const skill = bridge.skill?.(agent.session.id);
    if (skill?.script && ctx.get?.('attachments')) return scriptTool;
    const tool = skill?.tool;
    return tool && ctx.tools.get(tool.name) === tool ? tool : undefined;
  };
  const isolate = (agent: Agent) => {
    const tool = selectedTool(agent);
    const old = restrictions.get(agent);
    if (old && old.tool === tool) return;
    const dispose = agent.ctx.tools.restrict({ allow: [...novelToolNames, ...(tool ? [tool.name] : [])] });
    old?.dispose();
    restrictions.set(agent, { tool, dispose });
  };
  const release = (agent: Agent) => { restrictions.get(agent)?.dispose(); restrictions.delete(agent); };
  // Mask inherited tools before any model step, including resumed sessions.
  ctx.on('agent/created', ({ agent }) => isolate(agent));
  ctx.effect(() => bridge.onSkillChange?.(session => {
    for (const agent of restrictions.keys()) if (agent.session.id === session) isolate(agent);
  }) ?? (() => {}));
  ctx.on('agent/disposed', ({ agent }) => release(agent));
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    if (preset !== companionPreset) for (const agent of restrictions.keys()) {
      if (agent.session.id === sessionId) release(agent);
    }
  });
  ctx.effect(() => () => { for (const agent of restrictions.keys()) release(agent); });
  ctx.systemPrompt.suppressRuntimeContext();
  // Host subagent controls register a required context, which survives ordinary
  // suppression and is refreshed before model requests. Shadow it in this preset.
  ctx.systemPrompt.context({
    name: 'subagent:identity',
    order: 100,
    required: false,
    interpolate: false,
    text: () => '',
  });
  ctx.systemPrompt.section({
    name: 'novel-reader-persona',
    order: 100,
    complete: true,
    interpolate: false,
    text: ({ agent }) => assembleNovelPrompt(agent ? bridge.persona(agent.session.id) : undefined),
  });
  ctx.systemPrompt.context({
    name: 'novel-reader-selected-skill', order: 110, required: true, interpolate: false,
    text: ({ agent }) => agent ? bridge.skill?.(agent.session.id)?.content ?? '' : '',
  });
  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    isolate(agent);
    const decision = await next();
    if (decision.kind !== 'enter') return decision;
    const session = agent.session;
    const user = decision.messages.find(({ source }) => source?.kind === 'user' || source?.kind === 'retry');
    if (!user) return decision;
    const rpcId = user.source?.rpcId;
    bridge.confirmSkill?.(session.id, rpcId, turn);
    const active = rpcId ? bridge.admit(session.id, rpcId, turn, user.source?.kind === 'retry') : undefined;
    // A reading snapshot enables tools; it is never a condition for talking.
    // Clear a stale turn rather than using its position for a context-free message.
    if (!active) bridge.finish(session.id);
    return decision;
  });
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      bridge.endSkillTurn?.(session.id, event.data.turn);
      bridge.finish(session.id, event.data.turn);
    }
  });
  ctx.systemPrompt.context({
    name: 'novel-reader-position',
    order: 100,
    required: true,
    interpolate: false,
    text({ agent }) {
      if (!agent) return '';
      const session = agent.session.id;
      const active = bridge.active(session);
      if (!active || !bridge.book(session)) return '本轮阅读定位暂不可用，可以正常继续交流。请根据用户的问题、提供的原文和已有上下文回答。';
      const snapshot = active.snapshot;
      const current = snapshot.reading ?? snapshot;
      return snapshotLabel + JSON.stringify({
        title: snapshot.title, book_structure: snapshot.bookStructure ?? null, progress: snapshot.progress ?? null,
        readable_chapters: (active.protectedReading ? snapshot.readableChapters : snapshot.totalChapters ?? snapshot.readableChapters) ?? null,
        current: { chapter_id: current.chapter_id, title: current.chapter,
          chapter_number: snapshot.reading?.chapter_number, volume: snapshot.reading?.volume_title,
          previous_id: snapshot.previous_id, next_id: active.protectedReading ? snapshot.next_id : snapshot.unrestrictedNextId ?? snapshot.next_id,
          paragraphs: [current.firstParagraph, current.lastParagraph] },
        is_looking_back: snapshot.isLookingBack ?? compareBookPoints(current.end, spoilerBoundaryOf(snapshot)) < 0,
        spoiler_protection: active.protectedReading, sync: bridge.syncInfo(session),
        ...(snapshot.selection ? { selection: snapshot.selection.text } : {}),
      });
    },
  });
  const output = {
    schema: { type: 'json' as const },
    render(_args: unknown, value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
      const { source: _source, ...result } = value as Record<string, unknown>;
      return [{ type: 'text' as const, text: JSON.stringify(result) }];
    },
    presentationMeta(_args: unknown, value: unknown) {
      const result = value as { source?: { book: string; point?: { section: number; offset: number } } } | null;
      return result?.source ? { novelReader: result.source } : null;
    },
  };
  const register = (name: NovelToolName, description: string, parameters: ParameterSchemaSpec,
    parse: (args: Record<string, unknown>) => BookToolQuery | undefined, guidance: string) => {
    const failure = (args: unknown, fields?: string[]) => {
      const values = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
      const cursor = typeof values?.['cursor'] === 'string' ? values['cursor'] : undefined;
      const unexpected = values ? Object.keys(values).filter((key) => !(key in parameters)) : [];
      let reason = !values ? '参数必须是对象。' : unexpected.length ? '不接受这些参数：' + unexpected.join('、') + '。'
        : fields?.length ? fields.join('；') : '参数值不符合工具要求。';
      if (values && !unexpected.length) {
        if (name === 'read_chapters' && positive(values['start']) && positive(values['end']) && values['end'] < values['start'])
          reason = '结束章号 end=' + values['end'] + ' 小于起始章号 start=' + values['start'] + '。';
        else if (name === 'novel_chapters' && Array.isArray(values['chapter_numbers']))
          reason = 'chapter_numbers 必须是非空的原书正整数章号列表；不能包含 0、负数或字符串。';
        else if (name === 'continue_reading') reason = 'cursor 必须是非空字符串，且必须原样复制工具返回值。';
      }
      return modelResult(novelError('INVALID_ARGUMENTS', name + '：' + reason, guidance, {
        fields,
        next_call: cursor && values && Object.keys(values).length === 1 && name !== 'continue_reading' ? { tool: 'continue_reading', arguments: { cursor } }
          : name === 'read_current' || name === 'sync_reading' ? { tool: name, arguments: {} } : directoryRecovery,
      }));
    };
    const tool = defineTool({ name, description, parameters, output,
      async execute(args, { agent, signal, callId }) {
        const query = parse(args);
        if (!query) return failure(args, Object.keys(args));
        if (!agent) return modelResult(novelError('SESSION_UNAVAILABLE', '本工具没有绑定小说会话。', '请从当前书籍的 AI 面板创建或打开会话。'));
        const result = await bridge.query(agent.session.id, query, signal, callId);
        return modelResult(result);
      },
    });
    const execute = tool.execute;
    const definition: typeof tool = { ...tool, async execute(args, exec) {
      try { return await execute(args, exec); }
      catch (error) {
        if (error instanceof ToolArgsError) return failure(args, error.violations);
        if (exec.signal.aborted) return modelResult(novelError('READ_CANCELED', '本次读取已取消，没有确认同步成功。', '需要继续时重新发起读取。'));
        const reference = crypto.randomUUID();
        console.error('[novel-tools]', reference, error);
        return modelResult(novelError('INTERNAL_TOOL_ERROR', '工具执行遇到内部异常，错误编号：' + reference,
          '请重新打开本书后重试；如仍失败，请提供错误编号。不要通过猜测参数重试。'));
      }
    } };
    ctx.tools.register(definition);
    owned.add(definition);
  };
  register('read_current', '读取当前选区或可见页，可按字数扩读前后文。默认补前约三段、后约两段。', {
    before_chars: { type: 'integer', description: '向前扩读字数，默认 1000，最多 6000。' },
    after_chars: { type: 'integer', description: '向后扩读字数，默认 500，最多 4000。' },
  }, ({ before_chars, after_chars, ...rest }) => !Object.keys(rest).length &&
    (before_chars === undefined || nonnegative(before_chars)) && (after_chars === undefined || nonnegative(after_chars))
    ? { kind: 'near', before: 3, after: 2, ...(before_chars !== undefined ? { before_chars: Math.min(6000, before_chars) } : {}),
      ...(after_chars !== undefined ? { after_chars: Math.min(4000, after_chars) } : {}) } : undefined,
    '可直接调用 read_current({})，或用 before_chars、after_chars 指定非负整数。');
  register('sync_reading', '需要跟进用户新读内容时，获取本会话尚未同步的阅读正文。不接受参数，调用 sync_reading({})。起点、实际浏览区间和本轮目标由插件确定；跳读不等于读完中间章节。首次只取当前片段。讨论回翻位置时使用 read_current。', {},
    (args) => keysOnly(args, []) ? { kind: 'sync' } : undefined,
    'sync_reading 不接受位置或章号参数，直接调用 sync_reading({})。只在需要跟进新读内容时调用。');
  register('read_chapters', '用一种方式查正文：章节 ID、原书章号、相对当前章、标题关键词或全书进度。重号优先当前卷。', {
    chapter_ids: { ...stringList, description: '快照或目录中的一个或多个 chapter_id，可不连续。' },
    start: { ...numberOrTitle, description: '起始章号，接受 12、“12”或“第十二章”。' },
    end: { ...numberOrTitle, description: '可选结束章号，含该章。' },
    volume: { type: 'string', description: '按章号查询时可指定卷名。' },
    relative: { type: 'integer', description: '上一章用 -1，当前整章用 0，下一章用 1。' },
    relative_range: { type: 'array', items: { type: 'integer' }, description: '两个相对偏移，含首尾，例如 [-2,-1]。' },
    title_query: { type: 'string', description: '标题、原标题、别名或卷名关键词。' },
    progress: { type: 'number', description: '0 到 1 的全书进度，取附近约 4000 字。' },
    max_chars: { type: 'integer', description: '本次希望取得的最多正文字数。' },
  }, parseChapters, '请选择一种定位方式。章号范围需满足 end ≥ start，相对范围需含两个有序整数，max_chars 为正整数。');
  register('search_book', '按关键词或别名检索可读原文，依书中顺序返回片段。命满即停，total_matches 只计停止前确认的命中。检索不消耗正文额度。', {
    query: { ...stringList, required: true, description: '关键词或同义词列表，命中任意一个即可。' },
    scope: { type: 'string', enum: ['all', 'current_chapter', 'before_current'], description: '默认 all，可限定当前章或当前页之前。' },
    max_matches: { type: 'integer', description: '默认 8，最多 20。' },
    context_chars: { type: 'integer', description: '每侧上下文默认 120 字，最多 300 字。' },
  }, ({ query, scope, max_matches, context_chars, ...rest }) => {
    const terms = strings(query);
    if (Object.keys(rest).length || !terms.length || !terms.every(term => typeof term === 'string' && term.trim()) ||
      (max_matches !== undefined && !positive(max_matches)) || (context_chars !== undefined && !nonnegative(context_chars)) ||
      (scope !== undefined && scope !== 'all' && scope !== 'current_chapter' && scope !== 'before_current')) return;
    return { kind: 'search', query: terms.map(term => term.trim()), scope: scope ?? 'all',
      max_matches: Math.min(20, max_matches ?? 8), context_chars: Math.min(300, context_chars ?? 120) };
  }, 'query 需要非空关键词或列表，max_matches 为正整数，context_chars 为非负整数。');
  register('novel_chapters', '查询可读目录或分卷概览，每批最多 80 条。可按标题、别名、卷名、章号筛选。around=current 取当前章前后各 25 章。', {
    mode: { type: 'string', enum: ['chapters', 'volumes'] },
    around: { type: 'string', enum: ['current'] },
    query: { type: 'string', description: '可选标题关键词。' },
    chapter_numbers: { type: 'array', items: { type: 'integer' }, description: '可选原书章号列表，例如 [12,15,18]。' },
    volume: { type: 'string', description: '可选原书卷名。' },
  }, (args) => keysOnly(args, ['query', 'chapter_numbers', 'volume', 'mode', 'around']) &&
    (args['query'] === undefined || typeof args['query'] === 'string') &&
    (args['volume'] === undefined || typeof args['volume'] === 'string') &&
    (args['chapter_numbers'] === undefined || Array.isArray(args['chapter_numbers']) && args['chapter_numbers'].length > 0 && args['chapter_numbers'].every(positive))
      ? { kind: 'contents', ...(args['mode'] ? { mode: args['mode'] as 'chapters' | 'volumes' } : {}),
        ...(args['around'] ? { around: 'current' } : {}), ...(args['query'] ? { query: (args['query'] as string).trim() } : {}),
        ...(args['volume'] ? { volume: (args['volume'] as string).trim() } : {}),
        ...(args['chapter_numbers'] ? { chapter_numbers: args['chapter_numbers'] as number[] } : {}) } : undefined,
    'query 和 volume 使用字符串；chapter_numbers 使用原书正整数章号列表。目录续页使用 continue_reading，不能在这里传 cursor。');
  register('continue_reading', '继续尚未完成的正文读取或目录翻页，起点、结束位置、筛选条件和权限由原任务固定。把上一批结果的 next_cursor 原样传入 cursor，不传章号、不自行生成游标。next_call.when 为 now 时可本轮继续，为 next_turn 时必须等下一轮，不能绕过共享正文额度。', {
    cursor: { type: 'string', required: true, description: '上次结果中的 next_cursor，原样复制。' },
  }, (args) => keysOnly(args, ['cursor']) && typeof args['cursor'] === 'string' && !!args['cursor'].trim() && args['cursor'].length <= 160
    ? { cursor: args['cursor'] } : undefined,
    '只传一个非空 cursor 字符串，原样复制上次返回值。没有游标时重新调用原来的读取工具，不要自行拼接。');
  // A DSH 0.3 registry cannot query ctx.tools while resolving its own entries.
  // The skill-change listener already keeps the session's exact grant current.
  return installReadingToolPolicy(ctx, owned, scope => scope && restrictions.get(scope as Agent)?.tool);
}
