import {
  useEffect, useRef, useState, useSyncExternalStore,
  type CSSProperties, type ComponentType, type PointerEvent, type ReactNode, type RefObject,
} from 'react';
import { readerPath } from './path.js';
import {
  companionChannel, companionEndpoint, companionPreset, companionRequestBodyLimit,
  type BookPoll, type ReaderBook, type ReaderResult, type ReadingLocation, type ReadingSnapshot, type SyncState,
} from './protocol.js';
import { companionStyle } from './companion-style.js';
import { savedSkill, skillStoragePrefix, type SkillChoice } from './skill-choice.js';
import {
  defaultPersonaId, personaStorageKey, readNovelPersonaSettings,
  selectedNovelPersona, writeNovelPersonaSettings,
} from './persona.js';

export const conversationSlot = 'novel-reader.conversation';
// Keep fallback requests below 64 KiB after JSON escaping.
const personaChunkLength = 8_000;

interface SessionFace {
  rename(title: string): Promise<{ ok: boolean }>;
  beginSubmission(input: unknown): { requestId: string };
  prompt(content: unknown[], mode: 'queue' | 'steer', signal?: AbortSignal, requestId?: string): Promise<{ ok: boolean }>;
}
interface SessionReference {
  release(): void;
  ready: Promise<{ session: SessionFace }>;
}
type Source<T> = { getSnapshot(): T; subscribe(listener: () => void): () => void };

export interface SessionServices {
  sessions: {
    create(options: { agentPreset: string }): Promise<string>;
    retain(id: string, options: { source: string; facets?: { conversation: true } }): SessionReference;
    refresh(): Promise<void>;
    fork(options: { sessionId: string; increaseTitle: boolean }): Promise<string>;
    list: Source<{ byId: Record<string, { title?: string; displayTitle?: string }> }>;
  };
  workspaces: {
    list: Source<{ archivedSessionIds: string[]; pinnedSessionIds: string[] }>;
    archiveSession(id: string): Promise<void>;
    unarchiveSession(id: string): Promise<void>;
    pinSession(id: string): Promise<void>;
    unpinSession(id: string): Promise<void>;
  };
}

type View = 'chat' | 'trajectory';
type RenderSlot = (name: string, props: Record<string, unknown>) => ReactNode;
export interface PanelSlots {
  SessionProvider: ComponentType<{ session: SessionReference; children: ReactNode }>;
  renderSlot: RenderSlot;
}
interface ConversationProps {
  view: View;
  renderFactorySlot(
    name: string,
    props: { variant: 'embedded'; phase: 'active'; hero: false },
    options: { slots: { views: ComponentType<{ renderSlot: RenderSlot }> } },
  ): ReactNode;
}

function ChatView({ renderSlot }: { renderSlot: RenderSlot }) {
  return renderSlot('conversation.session', { view: 'chat' });
}

function TrajectoryView({ renderSlot }: { renderSlot: RenderSlot }) {
  return renderSlot('conversation.session', { view: 'trajectory' });
}

export function NovelConversation({ view, renderFactorySlot }: ConversationProps) {
  return renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false }, {
    slots: { views: view === 'chat' ? ChatView : TrajectoryView },
  });
}

type Entry = { id: string; token: string };
type BookState = { entries: Entry[]; selected?: string; protectedReading: boolean };
const storageKey = (id: string) => 'dsh.novel-reader.companion.' + id;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,160}$/.test(id);

function readState(book: string): BookState {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey(book)) ?? 'null');
    if (data && Array.isArray(data.entries)) {
      return {
        entries: data.entries.filter((entry: Entry) => entry && validId(entry.id) && validId(entry.token)),
        selected: data.selected,
        protectedReading: data.protectedReading !== false,
      };
    }
  } catch {
    // The first open or damaged local metadata starts with an empty book list.
  }
  return { entries: [], protectedReading: true };
}

function askReader<T>(
  frame: RefObject<HTMLIFrameElement | null>,
  book: string,
  type: 'book-query' | 'book-snapshot',
  request: { id: string; quoteSnapshot?: ReadingSnapshot },
  signal: AbortSignal,
  timeoutMs = 9000,
) {
  const reader = frame.current?.contentWindow;
  if (!reader) return Promise.resolve(undefined);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return new Promise<T | undefined>((resolve) => {
    const abort = () => {
      if (type === 'book-query') reader.postMessage({ channel: companionChannel, type: 'book-query-cancel', book, id: request.id }, location.origin);
      finish(undefined);
    };
    const finish = (value: T | undefined) => {
      window.removeEventListener('message', receive);
      deadline.removeEventListener('abort', abort);
      resolve(value);
    };
    const receive = (event: MessageEvent) => {
      const reply = event.data;
      if (
        event.source === reader && event.origin === location.origin &&
        reply?.channel === companionChannel && reply.type === (type === 'book-query' ? 'book-reply' : 'book-snapshot-reply') &&
        reply.book === book && reply.id === request.id
      ) finish(reply.value as T | undefined);
    };
    if (deadline.aborted) return abort();
    window.addEventListener('message', receive);
    deadline.addEventListener('abort', abort, { once: true });
    reader.postMessage({
      channel: companionChannel, type, book, ...request,
    }, location.origin);
  });
}

function NativeSession({
  entry, book, frame, services, slots, view, protectedReading, quoteSnapshot, clearQuote, onSync, onReading,
}: {
  entry: Entry;
  book: string;
  frame: RefObject<HTMLIFrameElement | null>;
  services: SessionServices;
  slots: PanelSlots;
  view: View;
  protectedReading: boolean;
  quoteSnapshot?: ReadingSnapshot;
  clearQuote(snapshot: ReadingSnapshot): void;
  onSync(state: SyncState): void;
  onReading(reading: ReadingLocation): void;
}) {
  const protection = useRef(protectedReading);
  protection.current = protectedReading;
  const [reference, setReference] = useState<SessionReference>();
  const [skillWarning, setSkillWarning] = useState('');
  const [error, setError] = useState('');
  const syncProtection = useRef<() => Promise<unknown> | undefined>(undefined);
  const pendingQuote = useRef(quoteSnapshot);
  const visibleQuote = useRef(quoteSnapshot);
  const consumeQuote = useRef(clearQuote);
  visibleQuote.current = quoteSnapshot;
  consumeQuote.current = clearQuote;

  useEffect(() => {
    pendingQuote.current = quoteSnapshot;
  }, [quoteSnapshot]);

  useEffect(() => {
    void syncProtection.current?.()?.catch(() => {});
  }, [protectedReading]);

  useEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const runningQueries = new Map<string, AbortController>();
    const instance = crypto.randomUUID();
    let owned: SessionReference | undefined;
    let restore: (() => void) | undefined;
    const requestBody = (op: string, fields: Record<string, unknown>) =>
      JSON.stringify({ op, book, session: entry.id, token: entry.token, instance, ...fields });
    const post = async (op: string, fields: Record<string, unknown> = {}, abort = signal) => {
      const response = await fetch(companionEndpoint, {
        method: 'POST', signal: abort, headers: { 'content-type': 'application/json' },
        body: requestBody(op, fields),
      });
      if (op === 'reply' && response.status === 404) return null;
      if (op === 'prepare' && !response.ok) {
        const value = await response.json().catch(() => null) as { message?: string } | null;
        return { rejected: response.status, message: value?.message };
      }
      if (!response.ok) {
        const reason = op.startsWith('skill-') ? await response.json().catch(() => null) : null;
        throw new Error(reason?.message ?? '阅读器桥接请求失败（' + response.status + '）');
      }
      return response.json();
    };
    let previouslySelected = false;
    const select = async (choice: SkillChoice | null, id?: string) => {
      previouslySelected = !!choice;
      await post('skill-select', { choice, id }, AbortSignal.any([signal, AbortSignal.timeout(6500)]));
    };
    const restoreSkill = async (choice: SkillChoice | undefined, id: string) => {
      if (!choice && !previouslySelected) return;
      try { await select(choice ?? null, choice ? id : undefined); if (!signal.aborted) setSkillWarning(''); }
      catch (e) { if (!signal.aborted) setSkillWarning(e instanceof Error ? e.message : '技能未启用。'); }
    };
    const onChoiceChanged = (event: StorageEvent) => {
      if (previouslySelected && (event.key === personaStorageKey || event.key === skillStoragePrefix + readNovelPersonaSettings().activeId || event.key === null))
        void select(null).catch(() => {});
    };
    window.addEventListener('storage', onChoiceChanged);
    const updateProtection = () => post('protection', { protectedReading: protection.current });
    const capture = () => {
      const quote = pendingQuote.current === visibleQuote.current ? pendingQuote.current : undefined;
      pendingQuote.current = undefined;
      const settings = readNovelPersonaSettings();
      return {
        protectedReading: protection.current,
        persona: selectedNovelPersona(settings)?.prompt,
        skill: savedSkill(settings.activeId),
        quote,
        snapshot: askReader<ReadingSnapshot>(
          frame, book, 'book-snapshot', { id: crypto.randomUUID(), quoteSnapshot: quote }, signal, 1500,
        ),
      };
    };
    const wrap = (session: SessionFace) => {
      const originalBegin = session.beginSubmission;
      const originalPrompt = session.prompt;
      const captures = new Map<string, ReturnType<typeof capture>>();
      let last: ReturnType<typeof capture> | undefined;
      const begin: SessionFace['beginSubmission'] = function (this: SessionFace, input) {
        const handle = originalBegin.call(this, input);
        captures.set(handle.requestId, capture());
        if (captures.size > 12) captures.delete(captures.keys().next().value!);
        return handle;
      };
      const prompt: SessionFace['prompt'] = async function (this: SessionFace, content, mode, caller, requestId) {
        const abort = caller ? AbortSignal.any([signal, caller]) : signal;
        const id = requestId ?? crypto.randomUUID();
        const pending = captures.get(id);
        let captured = last;
        if (content.length) {
          captured = pending && pending.quote === visibleQuote.current ? pending : capture();
        }
        captures.delete(id);
        let prepared = false;
        let accepted = false;
        try {
          // Reading context is optional enrichment, not a gate on native chat.
          try {
            const resultSnapshot = await captured?.snapshot;
            if (resultSnapshot && captured) {
              // Only the quoted excerpt the user attached can enter runtime context,
              // including when receiving a snapshot from an older reader frame.
              const { selection: _readerSelection, ...position } = resultSnapshot;
              const snapshot = captured.quote?.selection ? { ...position, selection: captured.quote.selection } : position;
              const preparationSignal = AbortSignal.any([abort, AbortSignal.timeout(2500)]);
              await post('hello', { protectedReading: protection.current, indexVersion: snapshot.indexVersion }, preparationSignal);
              const persona = captured.persona;
              const preparation = { id, snapshot, protectedReading: captured.protectedReading };
              let uploadPersona = persona && new Blob([requestBody('prepare', { ...preparation, persona })]).size >
                companionRequestBodyLimit ? persona : undefined;
              for (;;) {
                preparationSignal.throwIfAborted();
                const result = await post('prepare', {
                  ...preparation,
                  ...(uploadPersona ? { personaLength: uploadPersona.length } : { persona }),
                }, preparationSignal);
                if (!result?.rejected) { prepared = true; break; }
                if (result.rejected === 413 && persona && !uploadPersona) { uploadPersona = persona; continue; }
                if (result.rejected !== 409) throw new Error('阅读上下文暂不可用');
                await new Promise((resolve) => setTimeout(resolve, 300));
              }
              if (uploadPersona) {
                for (let offset = 0; offset < uploadPersona.length; offset += personaChunkLength) {
                  await post('persona-chunk', {
                    id, offset, chunk: uploadPersona.slice(offset, offset + personaChunkLength),
                  }, preparationSignal);
                }
              }
            }
          } catch {
            abort.throwIfAborted();
            if (prepared) void post('withdraw', { id }, AbortSignal.timeout(2500)).catch(() => {});
            prepared = false;
          }
          abort.throwIfAborted();
          const quoteText = !prepared && content.length ? captured?.quote?.selection?.text : undefined;
          const delivered = quoteText ? [...content, { type: 'text', text: '用户引用的原文：\n' + quoteText }] : content;
          await restoreSkill(captured ? captured.skill : savedSkill(readNovelPersonaSettings().activeId), id);
          abort.throwIfAborted();
          const result = await originalPrompt.call(this, delivered, mode, abort, id);
          accepted = result.ok;
          if (accepted) {
            last = captured;
            if (captured?.quote) consumeQuote.current(captured.quote);
          }
          return result;
        } finally {
          if (!accepted && previouslySelected) void post('skill-select', { choice: null, id }, AbortSignal.timeout(2500)).catch(() => {});
          if (!accepted && prepared) void post('withdraw', { id }).catch(() => {});
          if (!accepted && captured?.quote && visibleQuote.current === captured.quote && !pendingQuote.current) {
            pendingQuote.current = captured.quote;
          }
        }
      };
      session.beginSubmission = begin;
      session.prompt = prompt;
      return () => {
        if (session.beginSubmission === begin) session.beginSubmission = originalBegin;
        if (session.prompt === prompt) session.prompt = originalPrompt;
      };
    };
    const run = async () => {
      // DSH 0.3 computes chat and trajectory rows only for references retaining this facet.
      const retainConversation = () => services.sessions.retain(entry.id, {
        source: 'novelCompanion',
        facets: { conversation: true },
      });
      try {
        owned = retainConversation();
      } catch {
        await services.sessions.refresh();
        if (signal.aborted) return;
        owned = retainConversation();
      }
      const { session } = await owned.ready;
      if (signal.aborted) return;
      restore = wrap(session);
      setReference(owned);
      while (!signal.aborted) {
        try {
          const initial = await askReader<ReadingSnapshot>(frame, book, 'book-snapshot', { id: crypto.randomUUID() }, signal, 1500);
          if (signal.aborted) return;
          if (initial?.reading) onReading(initial.reading);
          await post('hello', { protectedReading: protection.current, indexVersion: initial?.indexVersion });
          syncProtection.current = updateProtection;
          const syncState: SyncState = await post('state');
          if (!signal.aborted) onSync(syncState);
          while (!signal.aborted) {
            const request: BookPoll | null = await post('poll');
            if (!request || signal.aborted) continue;
            if ('type' in request && request.type === 'sync-state') { onSync(request.state); continue; }
            if ('type' in request) { runningQueries.get(request.id)?.abort(); continue; }
            // Keep polling while the frame scans, so a Host cancellation can interrupt it.
            const controller = new AbortController();
            runningQueries.set(request.id, controller);
            const readSignal = AbortSignal.any([signal, controller.signal]);
            void askReader<ReaderResult>(frame, book, 'book-query', request, readSignal, request.query.kind === 'search' ? 119_000 : 9000)
              .then(value => !readSignal.aborted && post('reply', { id: request.id, value: value ??
                { status: 'unavailable', message: '阅读器没有返回正文。' } }))
              .catch(() => {}).finally(() => runningQueries.delete(request.id));
          }
        } catch {
          // Reconnect the optional reader bridge without replacing the chat UI.
          if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    };
    void run().catch((reason: unknown) => {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : 'AI 连接失败。');
    });
    return () => {
      lifetime.abort();
      window.removeEventListener('storage', onChoiceChanged);
      if (syncProtection.current === updateProtection) syncProtection.current = undefined;
      restore?.();
      void post('close', {}, AbortSignal.timeout(2500)).catch(() => {});
      owned?.release();
    };
  }, [book, entry.id, entry.token, frame, services, onSync, onReading]);

  if (error) return <p className="nr-message" role="alert">{error}</p>;
  if (!reference) return <p className="nr-message">正在打开 AI 会话…</p>;
  return (
    <slots.SessionProvider session={reference}>
      {skillWarning && <p className="nr-error" role="status">技能未就绪：{skillWarning}</p>}
      {slots.renderSlot(conversationSlot, { view })}
    </slots.SessionProvider>
  );
}

function SessionRailIcon({ open }: { open: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      {open ? <path d="M5 5h4v14H5z" fill="currentColor" stroke="none" /> : <path d="M9 4v16" />}
    </svg>
  );
}

function BookPanel({
  book, frame, services, slots, narrow, close, clearQuote,
}: {
  book: ReaderBook & { quoteSnapshot?: ReadingSnapshot };
  frame: RefObject<HTMLIFrameElement | null>;
  services: SessionServices;
  slots: PanelSlots;
  narrow: boolean;
  close(): void;
  clearQuote(snapshot: ReadingSnapshot): void;
}) {
  const [state, setState] = useState(() => readState(book.id));
  const [personaSettings, setPersonaSettings] = useState(readNovelPersonaSettings);
  const [view, setView] = useState<View>('chat');
  const [rail, setRail] = useState(false);
  const [archivedView, setArchivedView] = useState(false);
  const [settings, setSettings] = useState(false);
  const [renaming, setRenaming] = useState<Entry>();
  const [draftTitle, setDraftTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [syncState, setSyncState] = useState<SyncState>();
  const [sessionReading, setSessionReading] = useState<ReadingLocation>();
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{
    pointerId: number; startY: number; lastY: number; lastAt: number; velocity: number;
  } | undefined>(undefined);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const railToggle = useRef<HTMLButtonElement>(null);
  const railClose = useRef<HTMLButtonElement>(null);
  const chatArea = useRef<HTMLElement>(null);
  const handledQuote = useRef<ReadingSnapshot>(undefined);
  const catalog = useSyncExternalStore(
    (listener) => services.sessions.list.subscribe(listener),
    () => services.sessions.list.getSnapshot(),
  );
  const workspace = useSyncExternalStore(
    (listener) => services.workspaces.list.subscribe(listener),
    () => services.workspaces.list.getSnapshot(),
  );
  const archived = new Set(workspace.archivedSessionIds);
  const pinned = new Set(workspace.pinnedSessionIds);
  const current = state.entries.find(({ id }) => id === state.selected && !archived.has(id));
  useEffect(() => { setSyncState(undefined); }, [current?.id]);
  const rows = state.entries.filter(({ id }) => archived.has(id) === archivedView)
    .sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
  const titleOf = (id: string) => catalog.byId[id]?.title || '新会话';
  const update = (change: (previous: BookState) => BookState) => {
    setState((previous) => {
      const next = change(previous);
      localStorage.setItem(storageKey(book.id), JSON.stringify(next));
      return next;
    });
  };

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === personaStorageKey || event.key === null) {
        setPersonaSettings(readNovelPersonaSettings());
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const selectPersona = (id: string) => {
    const latest = readNovelPersonaSettings();
    const activeId = latest.personas.some((persona) => persona.id === id) ? id : defaultPersonaId;
    const next = { ...latest, activeId };
    try {
      writeNovelPersonaSettings(next);
      setPersonaSettings(next);
      setError('');
    } catch {
      setError('无法切换人设，请检查浏览器存储后重试。');
    }
  };

  useEffect(() => {
    if (chatArea.current) chatArea.current.inert = narrow && rail;
    if (narrow && rail) railClose.current?.focus({ preventScroll: true });
  }, [narrow, rail]);

  useEffect(() => {
    const element = panel.current;
    return () => {
      clearTimeout(dismissTimer.current);
      dismissTimer.current = undefined;
      drag.current = undefined;
      element?.removeAttribute('data-nr-sheet-dragging');
      element?.style.removeProperty('--nr-sheet-transform');
    };
  }, [narrow]);

  const moveSheet = (event: PointerEvent<HTMLButtonElement>) => {
    const gesture = drag.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const elapsed = event.timeStamp - gesture.lastAt;
    if (elapsed > 0) gesture.velocity = (event.clientY - gesture.lastY) / elapsed;
    gesture.lastY = event.clientY;
    gesture.lastAt = event.timeStamp;
    const offset = Math.max(0, event.clientY - gesture.startY);
    panel.current?.style.setProperty('--nr-sheet-transform', 'translate3d(0,' + offset + 'px,0)');
  };

  const releaseSheet = (event: PointerEvent<HTMLButtonElement>, canceled = false) => {
    const gesture = drag.current;
    const element = panel.current;
    if (!gesture || gesture.pointerId !== event.pointerId || !element) return;
    drag.current = undefined;
    element.removeAttribute('data-nr-sheet-dragging');
    const offset = event.clientY - gesture.startY;
    const velocity = event.timeStamp - gesture.lastAt <= 90 ? gesture.velocity : 0;
    if (!canceled && (offset >= element.clientHeight / 2 || (offset >= 24 && velocity > 0.5))) {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        close();
      } else {
        element.style.setProperty('--nr-sheet-transform', 'translate3d(0,100%,0)');
        dismissTimer.current = setTimeout(close, 230);
      }
    } else element.style.removeProperty('--nr-sheet-transform');
  };

  const closeRail = () => {
    setRail(false);
    requestAnimationFrame(() => railToggle.current?.focus({ preventScroll: true }));
  };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法完成会话操作。');
    } finally {
      setBusy(false);
    }
  };
  const select = (id: string) => {
    update((previous) => ({ ...previous, selected: id }));
    setView('chat');
    if (narrow) setRail(false);
  };
  const addSession = (id: string) => {
    update((previous) => ({ ...previous, entries: [...previous.entries, { id, token: crypto.randomUUID() }], selected: id }));
    setView('chat');
    setArchivedView(false);
    if (narrow) setRail(false);
  };
  const createSession = () => void run(async () =>
    addSession(await services.sessions.create({ agentPreset: companionPreset })),
  );

  useEffect(() => {
    const quote = book.quoteSnapshot;
    if (!quote || handledQuote.current === quote || busy) return;
    handledQuote.current = quote;
    setView('chat');
    setRail(false);
    if (!current) {
      const recent = state.entries.findLast((entry) => !archived.has(entry.id));
      if (recent) select(recent.id);
      else createSession();
    }
  }, [book.quoteSnapshot, busy, current, state.entries, archived, select, createSession]);

  const theme = {
    '--nr-paper': book.theme?.paper || '#f7efe3',
    '--nr-ink': book.theme?.ink || '#392921',
    '--nr-accent': book.theme?.accent || '#855340',
  } as CSSProperties;

  return (
    <aside ref={panel} className="nr-companion" aria-label="AI 面板" data-narrow={narrow} style={theme}>
      {narrow && (
        <button type="button" className="nr-handle" aria-label="下拉收起 AI 面板"
          onClick={(event) => { if (event.detail === 0) close(); }}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || dismissTimer.current !== undefined) return;
            drag.current = {
              pointerId: event.pointerId, startY: event.clientY, lastY: event.clientY,
              lastAt: event.timeStamp, velocity: 0,
            };
            panel.current?.setAttribute('data-nr-sheet-dragging', '');
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={moveSheet}
          onPointerUp={releaseSheet}
          onPointerCancel={(event) => releaseSheet(event, true)}
          onLostPointerCapture={(event) => releaseSheet(event, true)}
        ><span /></button>
      )}
      {narrow && rail && (
        <button type="button" className="nr-rail-dismiss" aria-label="点外收起会话侧栏"
          tabIndex={-1} onClick={closeRail} />
      )}
      <div className="nr-companion-body">
        {rail && (
          <nav className="nr-rail" id="nr-session-rail" aria-label="本书会话"
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.defaultPrevented) return;
              event.preventDefault();
              event.stopPropagation();
              closeRail();
            }}>
            <div className="nr-rail-title">
              {narrow && (
                <button type="button" ref={railClose} aria-label="收起本书会话侧栏"
                  onClick={closeRail}><SessionRailIcon open /></button>
              )}
              <strong title={book.title}>{book.title}</strong>
            </div>
            <button disabled={busy} onClick={createSession}>＋ 新会话</button>
            <div className="nr-rail-heading">
              <span>{archivedView ? '已归档' : '本书会话'}</span>
              <button onClick={() => setArchivedView(!archivedView)}>{archivedView ? '返回' : '归档'}</button>
            </div>
            {rows.map((entry) => (
              <div className="nr-session-row" key={entry.id} data-selected={entry.id === current?.id}>
                <button className="nr-session-name" title={titleOf(entry.id)} disabled={archivedView}
                  onClick={() => select(entry.id)}>{titleOf(entry.id)}</button>
                <details className="nr-row-actions">
                  <summary aria-label={titleOf(entry.id) + '的更多操作'}>⋯</summary>
                  <div>
                    {archivedView ? (
                      <button onClick={() => void run(() => services.workspaces.unarchiveSession(entry.id))}>取消归档</button>
                    ) : (
                      <>
                        <button onClick={() => { setDraftTitle(titleOf(entry.id)); setRenaming(entry); }}>重命名</button>
                        <button onClick={() => void run(async () => addSession(
                          await services.sessions.fork({ sessionId: entry.id, increaseTitle: true }),
                        ))}>分叉</button>
                        <button onClick={() => void run(() => pinned.has(entry.id)
                          ? services.workspaces.unpinSession(entry.id)
                          : services.workspaces.pinSession(entry.id))}>{pinned.has(entry.id) ? '取消置顶' : '置顶'}</button>
                        <button onClick={() => void run(() => services.workspaces.archiveSession(entry.id))}>归档</button>
                      </>
                    )}
                    <button onClick={() => void run(() => navigator.clipboard.writeText(entry.id))}>复制会话 ID</button>
                  </div>
                </details>
              </div>
            ))}
          </nav>
        )}
        <section className="nr-chat" ref={chatArea} aria-label="Agent 会话">
          <header className="nr-chat-header">
            <div className="nr-chat-title-row">
              <button type="button" ref={railToggle} aria-label="切换本书会话侧栏"
                aria-expanded={rail} aria-controls={rail ? 'nr-session-rail' : undefined}
                onClick={() => setRail(!rail)}><SessionRailIcon open={rail} /></button>
              <strong>{current ? titleOf(current.id) : 'AI'}</strong>
              <select className="nr-persona-select" aria-label="Agent 人设"
                title="切换 Agent 人设，从下一条消息生效"
                value={personaSettings.activeId} onChange={(event) => selectPersona(event.currentTarget.value)}>
                <option value={defaultPersonaId}>默认小说伴读</option>
                {personaSettings.personas.map((persona) => (
                  <option key={persona.id} value={persona.id}>{persona.name}</option>
                ))}
              </select>
              <button className="nr-close" aria-label="收起 AI 面板" onClick={close}>×</button>
            </div>
            <div className="nr-chat-tabs">
              <button aria-pressed={view === 'chat'} onClick={() => setView('chat')}>对话</button>
              <button aria-pressed={view === 'trajectory'} onClick={() => setView('trajectory')}>轨迹</button>
              <button className="nr-spoiler" onClick={() => setSettings(true)}>
                防剧透 · {state.protectedReading ? '开启' : '关闭'}
              </button>
            </div>
            <div className="nr-reading-status" aria-live="polite">
              <span>当前阅读：{(book.reading ?? sessionReading)?.chapter ?? '正在获取位置'}
                {(book.reading ?? sessionReading) && ' · 第' + (book.reading ?? sessionReading)!.lastParagraph + '段'}</span>
              <span>{syncState?.last ? '本会话已同步：' + syncState.last.chapter + ' · 第' + syncState.last.lastParagraph + '段' +
                (syncState.has_gaps ? '（分段同步）' : '') : '本会话尚未同步正文'}</span>
            </div>
          </header>
          {book.quoteSnapshot?.selection && (
            <div className="nr-selected-quote">
              <span title={book.quoteSnapshot.selection.text}>选中原文：{book.quoteSnapshot.selection.text}</span>
              <button type="button" aria-label="清除选区" onClick={() => clearQuote(book.quoteSnapshot!)}>×</button>
            </div>
          )}
          {error && <p className="nr-error" role="alert">{error}</p>}
          {current ? (
            <NativeSession key={current.id} entry={current} book={book.id} frame={frame}
              services={services} slots={slots} view={view} protectedReading={state.protectedReading}
              onSync={setSyncState} onReading={setSessionReading}
              quoteSnapshot={book.quoteSnapshot} clearQuote={clearQuote} />
          ) : (
            <div className="nr-message">
              <p>选择本书的会话，或新建会话与 AI 对话。</p>
              {!rail && <button disabled={busy} onClick={createSession}>＋ 新会话</button>}
            </div>
          )}
        </section>
      </div>
      {settings && (
        <div className="nr-overlay">
          <section role="dialog" aria-label="防剧透模式">
            <button className="nr-close" aria-label="关闭防剧透设置" onClick={() => setSettings(false)}>×</button>
            <h3>防剧透模式</h3>
            <p>开启后，工具可查阅从书籍开头到你曾读到的最远位置的内容，回翻不会缩小范围。关闭后，工具可以查阅全书。这个设置只影响后续取文，不会限制继续对话，也不要求新建会话。</p>
            <label>启用防剧透 <input type="checkbox" role="switch" checked={state.protectedReading}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                update((previous) => ({ ...previous, protectedReading: checked }));
              }} /></label>
          </section>
        </div>
      )}
      {renaming && (
        <div className="nr-overlay">
          <form aria-label="重命名会话" role="dialog" onSubmit={(event) => {
            event.preventDefault();
            if (!draftTitle.trim()) return;
            void run(async () => {
              const ref = services.sessions.retain(renaming.id, { source: 'novelCompanion' });
              try {
                const result = await (await ref.ready).session.rename(draftTitle.trim());
                if (!result.ok) throw new Error('重命名失败。');
                setRenaming(undefined);
              } finally { ref.release(); }
            });
          }}>
            <h3>重命名会话</h3>
            <input aria-label="会话名称" value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} />
            <button type="button" onClick={() => setRenaming(undefined)}>取消</button>
            <button type="submit" disabled={busy}>保存名称</button>
          </form>
        </div>
      )}
    </aside>
  );
}

export function ReaderPanel({ services, ...slots }: PanelSlots & { services: SessionServices }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [book, setBook] = useState<(ReaderBook & { quoteSnapshot?: ReadingSnapshot }) | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const iframe = frame.current;
    let observer: MutationObserver | undefined;
    let repaint = 0;
    const connectTheme = () => {
      observer?.disconnect();
      const doc = iframe?.contentDocument;
      const view = iframe?.contentWindow;
      if (!doc?.documentElement || !view) return;
      const syncTheme = () => {
        cancelAnimationFrame(repaint);
        repaint = requestAnimationFrame(() => {
          for (const element of [doc.querySelector('.library-page, .header-bar, main'), doc.body, doc.documentElement]) {
            if (!element) continue;
            const color = view.getComputedStyle(element).backgroundColor;
            if (color && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') {
              root.current?.style.setProperty('--nr-reader-paper', color);
              break;
            }
          }
        });
      };
      observer = new MutationObserver(syncTheme);
      observer.observe(doc.documentElement, { attributes: true });
      syncTheme();
    };
    iframe?.addEventListener('load', connectTheme);
    connectTheme();
    return () => { iframe?.removeEventListener('load', connectTheme); observer?.disconnect(); cancelAnimationFrame(repaint); };
  }, []);
  useEffect(() => {
    const measure = new ResizeObserver(([entry]) => { if (entry) setNarrow(entry.contentRect.width < 700); });
    const readerRoot = root.current;
    if (readerRoot) measure.observe(readerRoot);
    const viewport = window.visualViewport;
    const syncViewport = () => {
      const top = viewport?.scale === 1 ? Math.max(0, viewport.offsetTop) : 0;
      const bottom = viewport?.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - top) : 0;
      readerRoot?.style.setProperty('--nr-viewport-top', top + 'px');
      readerRoot?.style.setProperty('--nr-viewport-bottom', bottom + 'px');
    };
    syncViewport();
    viewport?.addEventListener('resize', syncViewport);
    viewport?.addEventListener('scroll', syncViewport);
    const receive = (event: MessageEvent) => {
      const message = event.data;
      if (event.origin !== location.origin || event.source !== frame.current?.contentWindow ||
        message?.channel !== companionChannel) return;
      if (message.type === 'open' && validId(message.book?.id) && typeof message.book.title === 'string') {
        setBook((current) => current?.id === message.book.id ? null : message.book);
      } else if (message.type === 'open-selection' && validId(message.book?.id) &&
        typeof message.book.title === 'string' && typeof message.snapshot?.selection?.text === 'string') {
        setBook({ ...message.book, reading: message.snapshot.reading, quoteSnapshot: message.snapshot });
      } else if (message.type === 'closed') {
        setBook((current) => current?.id === message.book ? null : current);
      } else if (message.type === 'position' && message.reading && typeof message.reading.chapter === 'string') {
        setBook((current) => current && current.id === message.book ? { ...current, reading: message.reading } : current);
      }
    };
    window.addEventListener('message', receive);
    return () => {
      measure.disconnect();
      viewport?.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('scroll', syncViewport);
      window.removeEventListener('message', receive);
    };
  }, []);
  return (
    <div className="nr-root" ref={root} data-dsh-reader-root>
      <style>{companionStyle}</style>
      <iframe ref={frame} title="Readest 小说书库" src={readerPath} allow="fullscreen" inert={narrow && !!book} />
      {book && <BookPanel key={book.id} book={book} frame={frame} services={services}
        slots={slots} narrow={narrow} close={() => setBook(null)}
        clearQuote={(snapshot) => setBook((current) => current?.quoteSnapshot === snapshot
          ? { ...current, quoteSnapshot: undefined } : current)} />}
    </div>
  );
}
