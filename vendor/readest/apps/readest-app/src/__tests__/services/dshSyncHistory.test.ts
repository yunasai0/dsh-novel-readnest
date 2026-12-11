// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { readingSyncState, recordReadingOrigin } from '@dsh-reader/sync-history';
import { snapshotLabel, type NovelSession } from '@dsh-reader/reading-history';
import type { ReadingProvenance } from '@dsh-reader/protocol';

const point = (offset: number) => ({ section: 0, offset });
const source: ReadingProvenance = { book: 'book', owner: 'session', indexVersion: 2, turn: 1,
  sync: { baseline: point(0), target: point(10), delivered: [{ start: point(0), end: point(10) }] } };
const makeSession = (events: { type: string; data: unknown }[], id = 'session'): NovelSession =>
  ({ id, seq: events.length, eventAt: (seq) => events[seq] });

describe('synchronization receipts', () => {
  it('stores the origin off the model surface before any tool or reply and restores it from the log', () => {
    const id = SessionId('session');
    const session = Session.create(id);
    recordReadingOrigin(session, { owner: id, book: 'book', indexVersion: 3, baseline: point(17) });
    expect(session.surface.nodes).toHaveLength(0);
    const restored = Session.create(id, JSON.parse(JSON.stringify(session.snapshotEvents())));
    expect(readingSyncState(restored, 'book', 3)).toEqual({ baseline: point(17), covered: [] });
    expect(readingSyncState(restored, 'another', 3)).toEqual({ covered: [] });
    expect(readingSyncState(restored, 'book', 4)).toEqual({ covered: [] });
  });

  it('recovers a legacy context origin even when that turn was aborted without tools', () => {
    const legacy = { owner: 'session', book: 'book', indexVersion: 2, reading: { start: point(4), end: point(10) } };
    const history = makeSession([{ type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: snapshotLabel + JSON.stringify(legacy) }] } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }]);
    expect(readingSyncState(history, 'book', 2)).toEqual({ baseline: point(4), covered: [] });
  });
  it('requires a successful parent result and later reply before committing PTC reads', () => {
    const start = [{ type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/ptc-dispatch', data: { rootCallId: 'outer', isError: false, meta: { novelReader: source } } }];
    const end = [{ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '回复' }] } } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }];
    expect(readingSyncState(makeSession([...start, ...end]), 'book', 2).covered).toEqual([]);
    const completed = [...start, { type: 'tool/result', data: { message: { source: { callId: 'outer' }, isError: false } } }, ...end];
    expect(readingSyncState(makeSession(completed), 'book', 2).covered).toEqual(source.sync!.delivered);
    expect(readingSyncState(makeSession(completed, 'another-session'), 'book', 2).covered).toEqual([]);
    expect(readingSyncState(makeSession(completed), 'book', 3).covered).toEqual([]);
  });

});
