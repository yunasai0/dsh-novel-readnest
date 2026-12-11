export const companionChannel = 'readest-companion-v1';
export const companionPreset = 'readest-companion';
export const companionEndpoint = '/novel-reader/companion-bridge';
export const companionRequestBodyLimit = 32 * 1024 * 1024;
export const roundBookBudget = 30_000;
export const novelToolNames = ['read_current', 'sync_reading', 'read_chapters', 'search_book', 'novel_chapters', 'continue_reading'] as const;
export type NovelToolName = typeof novelToolNames[number];

export interface BookPoint {
  section: number;
  offset: number;
}

export interface BookRange { start: BookPoint; end: BookPoint }
export interface ReadingLocation extends BookRange {
  chapter_id?: string;
  chapter: string;
  chapter_number?: number;
  volume_title?: string;
  firstParagraph: number;
  lastParagraph: number;
  ranges?: BookRange[];
}

export interface NovelNextCall {
  tool: NovelToolName;
  arguments: Record<string, unknown>;
  when?: 'now' | 'next_turn' | 'after_user_action';
}

export interface NovelToolError {
  code: string;
  message: string;
  retryable: boolean;
  guidance: string;
  fields?: string[];
}

export const isChapterId = (value: unknown): value is string =>
  typeof value === 'string' && /^ch_[a-f0-9]{16}$/.test(value);

export interface ReadingSnapshot {
  bookStructure?: 'standard' | 'multi_volume' | 'unnumbered_titles' | 'unsectioned';
  readableChapters?: number;
  totalChapters?: number;
  totalChars?: number;
  progress?: string;
  previous_id?: string;
  next_id?: string;
  /** The next chapter before clipping, for turns with spoiler protection off. */
  unrestrictedNextId?: string;
  isLookingBack?: boolean;
  /** Internal UTF-16 offsets used to measure gaps spanning several sections. */
  sectionStarts?: number[];
  title: string;
  chapter: string;
  chapter_id?: string;
  endChapter?: string;
  end_chapter_id?: string;
  chapterSource?: BookPoint;
  firstParagraph: number;
  lastParagraph: number;
  start: BookPoint;
  end: BookPoint;
  // Frozen furthest reading position; older clients fall back to the visible page end.
  spoilerBoundary?: BookPoint;
  indexVersion?: number;
  reading?: ReadingLocation;
  visibleRanges?: BookRange[];
  visitedRanges?: BookRange[];
  /** Live selection coordinates for an on-demand read_current call. No text accompanies them. */
  currentSelectionRanges?: BookRange[];
  /** Text explicitly attached by the reader and displayed in the composer's quote bar. */
  selection?: { text: string; start?: BookPoint; end: BookPoint; ranges?: BookRange[] };
}

export type ChapterQuery = (
  | { kind: 'chapter'; chapter_id: string }
  | { kind: 'range'; start_chapter_id: string; end_chapter_id: string }
  | { kind: 'ids'; chapter_ids: string[] }
  | { kind: 'numbers'; start: number; end: number; volume?: string }
  | { kind: 'relative'; from: number; to: number }
  | { kind: 'title'; title_query: string }
  | { kind: 'progress'; progress: number }
) & { max_chars?: number };

export type SearchQuery = { kind: 'search'; query: string | string[]; scope?: 'all' | 'current_chapter' | 'before_current';
  max_matches?: number; context_chars?: number };
export type BookQuery = ChapterQuery | SearchQuery
  | { kind: 'near'; before: number; after: number; before_chars?: number; after_chars?: number }
  | { kind: 'segments'; ranges: BookRange[]; max_chars?: number }
  | { kind: 'contents'; query?: string; chapter_numbers?: number[]; volume?: string; mode?: 'chapters' | 'volumes'; around?: 'current' };

export type BookToolQuery = BookQuery | { kind: 'sync' } | { cursor: string };

export interface BookChapter {
  chapter_id: string;
  title: string;
  volume_title?: string;
  chapter_number?: number;
  volume_number?: number;
  kind: 'chapter' | 'unsectioned';
  previous_id?: string;
  next_id?: string;
}

export interface BookExcerpt extends BookChapter {
  progress?: string;
  part_ids?: string[];
  coverage: 'full' | 'partial' | 'unavailable';
  text?: string;
  paragraphs?: [number, number];
  range?: { start: BookPoint; end: BookPoint };
  location?: { start: { paragraph: number; character: number }; end: { paragraph: number; character: number } };
  end_notice?: string;
}

export interface BookResult {
  warnings?: string[];
  status: 'ok' | 'partial' | 'blocked' | 'ambiguous' | 'not_found' | 'unavailable' | 'invalid_request' | 'invalid_cursor';
  chapters?: BookExcerpt[];
  contents?: BookChapter[];
  candidates?: (BookChapter & { preview: string })[];
  other_matches?: Pick<BookChapter, 'chapter_id' | 'title' | 'volume_title'>[];
  sample_chapters?: BookChapter[];
  volumes?: { volume_title: string; volume_number?: number; chapter_count: number; first_chapter_id: string;
    first_title: string; last_title: string; start_chapter_number?: number; end_chapter_number?: number }[];
  matches?: (Pick<BookChapter, 'chapter_id' | 'title' | 'chapter_number' | 'volume_title'> & { progress: string; snippet: string })[];
  returned_matches?: number;
  /** Matches observed before stopping, a lower bound when match_limit_reached is true. */
  total_matches?: number;
  match_limit_reached?: boolean;
  truncated_by_spoiler?: boolean;
  stopReason?: 'completed' | 'spoiler_limit' | 'batch_limit' | 'round_budget' | 'max_chars';
  nextCursor?: string;
  message?: string;
  error?: NovelToolError;
  next_call?: NovelNextCall;
  end_notice?: string;
  budget?: { limit_chars: number; returned_chars: number; used_chars: number; remaining_chars: number };
  sync?: { state: 'not_started' | 'pending' | 'up_to_date' | 'partial'; has_gaps: boolean; target: BookPoint };
}

export interface ReaderResult extends BookResult {
  next?: BookPoint;
  last?: BookPoint;
  deliveredRanges?: BookRange[];
  skippedRanges?: BookRange[];
  resolvedRanges?: BookRange[];
  limits?: ('spoiler_limit' | 'round_budget')[];
}

export interface BookRequest {
  id: string;
  query: BookQuery;
  snapshot: ReadingSnapshot;
  protectedReading: boolean;
  cutoff: BookPoint;
  limit: number;
  resume?: BookPoint;
}

export interface SyncState {
  baseline?: BookPoint;
  covered: BookRange[];
  skipped?: BookRange[];
  last?: ReadingLocation;
  has_gaps?: boolean;
}

export type BookPoll = BookRequest | { type: 'sync-state'; state: SyncState } | { type: 'cancel-query'; id: string };

export interface ReadTask {
  id: string;
  issuedTurn?: number;
  owner: string;
  book: string;
  indexVersion: number;
  query: BookQuery;
  snapshot: ReadingSnapshot;
  resume?: BookPoint;
  boundary?: BookPoint;
  sync?: { baseline: BookPoint; target: BookPoint; has_gaps: boolean };
  current?: { baseline: BookPoint; target: BookPoint; ranges: BookRange[] };
}

export interface ReadingProvenance {
  book: string;
  point?: BookPoint;
  indexVersion?: number;
  owner?: string;
  turn?: number;
  cursor?: ReadTask;
  sync?: { baseline: BookPoint; delivered: BookRange[]; skipped?: BookRange[]; target: BookPoint; last?: ReadingLocation };
}

export interface ReadingOrigin {
  book: string;
  owner: string;
  indexVersion: number;
  baseline: BookPoint;
}

export interface ReaderBook {
  id: string;
  title: string;
  reading?: ReadingLocation;
  theme?: { paper: string; ink: string; accent: string };
}
