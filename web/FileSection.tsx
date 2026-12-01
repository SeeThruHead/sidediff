import { PatchDiff } from '@pierre/diffs/react';
import { type KeyboardEvent, type ReactNode, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { type Diagnostic, isComment } from '../src/protocol';
import { useDiagnostics, useSquiggles } from './squiggles';
import { useAtom, useAtomValue } from '@effect/atom-react';
import { readFile, replyToThread, resolveThread, snapshotAtom, startThread, toComment } from './client';
import { tokenHandlers } from './code';
import { draftAtom, replyDraft, threadDraft } from './drafts';
import { SectionLink } from './Explainer';
import { RichText } from './Markdown';
import { type FilePatch, type Note, isLineInDiff } from './patch';
import type { PaletteName } from './themes';
import { diffCss, palettes } from './themes';
import type { Point } from './vim/actions';
import { markUnread, watchShadow } from './vim/dom';

export type ComposeRequest = { readonly side: 'additions' | 'deletions'; readonly line: number; readonly nonce: number };

interface Placement {
  readonly id: string;
  readonly top: number;
}

const GAP = 8;

const fetchSide = readFile;

const loadSides = async (file: FilePatch) => {
  const oldPath = file.previousPath ?? file.path;
  const [oldContents, newContents] = await Promise.all([
    fetchSide('old', oldPath),
    fetchSide('new', file.path),
  ]);

  return {
    oldFile: { name: oldPath, contents: oldContents },
    newFile: { name: file.path, contents: newContents },
  };
};

const DiffStat = ({ additions, deletions }: { additions: number; deletions: number }) => {
  const total = additions + deletions;
  const filled = (count: number) => (total === 0 ? 0 : Math.round((count / total) * 5));
  const added = filled(additions);
  const removed = Math.min(5 - added, filled(deletions));

  return (
    <span className="diffstat" aria-label={`${additions} additions, ${deletions} deletions`}>
      <span className="add">+{additions}</span>
      <span className="del">-{deletions}</span>
      <span className="blocks">
        {Array.from({ length: 5 }, (_, index) => (
          <span
            key={index}
            className={index < added ? 'block add' : index < added + removed ? 'block del' : 'block'}
          />
        ))}
      </span>
    </span>
  );
};

const COMPOSER = 'composer';

type Composer = { readonly side: 'additions' | 'deletions'; readonly line: number };

type LineMark = {
  side: 'additions' | 'deletions';
  lineNumber: number;
  metadata: { id: string; type: 'anchor' | 'comment' | 'composer' };
};

const oldestFirst = (notes: readonly Note[]) =>
  notes.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

const place = (
  notes: readonly { readonly id: string }[],
  anchorTop: (id: string) => number | null,
  heightOf: (id: string) => number,
): Placement[] =>
  notes
    .map((note, index) => ({ id: note.id, desired: anchorTop(note.id) ?? index * 24 }))
    .toSorted((a, b) => a.desired - b.desired)
    .reduce<Placement[]>((placed, { id, desired }) => {
      const previous = placed.at(-1);
      const floor = previous === undefined ? 0 : previous.top + heightOf(previous.id) + GAP;

      return [...placed, { id, top: Math.max(desired, floor) }];
    }, []);

const submitOnEnter = (submit: () => void) => (event: KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== 'Enter') return;
  if (event.shiftKey) return;
  if (event.nativeEvent.isComposing) return;

  event.preventDefault();
  submit();
};

const useWorking = (noteId: string) => {
  const snapshot = useAtomValue(snapshotAtom);
  if (snapshot._tag !== 'Success') return undefined;

  return snapshot.value?.working.find((entry) => entry.noteId === noteId);
};

const useSecondsSince = (since: string | undefined) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (since === undefined) return;

    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since]);

  return since === undefined ? 0 : Math.max(0, Math.round((now - Date.parse(since)) / 1000));
};

const elapsed = (seconds: number) => (seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`);

const WorkingRow = ({ noteId }: { noteId: string }) => {
  const working = useWorking(noteId);
  const seconds = useSecondsSince(working?.since);
  if (working === undefined) return null;

  return (
    <div className="thread-working" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      <span className="thread-working-text">{working.status ?? 'Agent is working'}</span>
      <span className="thread-working-time">{elapsed(seconds)}</span>
    </div>
  );
};

type LineSide = 'additions' | 'deletions';

const lineLabel = (side: LineSide, line: number) => `${side === 'deletions' ? 'L' : 'R'}${line}`;

const CommentBox = ({
  draftOf,
  placeholder,
  submitLabel,
  autoFocus,
  onSubmit,
  onCancel,
  extra,
}: {
  draftOf: string;
  placeholder: string;
  submitLabel: string;
  autoFocus: boolean;
  onSubmit: (body: string) => void;
  onCancel?: () => void;
  extra?: ReactNode;
}) => {
  const [draft, setDraft] = useAtom(draftAtom(draftOf));
  const input = useRef<HTMLTextAreaElement | null>(null);
  const submit = () => {
    if (draft.trim() === '') return;

    onSubmit(draft.trim());
    setDraft('');
  };
  const cancel = () => {
    if (onCancel === undefined) return;

    setDraft('');
    onCancel();
  };

  useEffect(() => {
    if (!autoFocus) return;

    const frame = requestAnimationFrame(() => {
      const end = input.current?.value.length ?? 0;
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(end, end);
    });
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  return (
    <>
      <textarea
        ref={input}
        className="comment-input"
        placeholder={placeholder}
        rows={2}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') cancel();
          submitOnEnter(submit)(event);
        }}
      />
      <div className="comment-actions">
        <button className="primary" disabled={draft.trim() === ''} onClick={submit}>
          {submitLabel}
        </button>
        {onCancel && <button onClick={cancel}>Cancel</button>}
        {extra}
      </div>
    </>
  );
};

const InlineThread = ({ note }: { note: Note }) => {
  const resolved = note.resolved === true;
  const [collapsed, setCollapsed] = useState(resolved);
  const replies = note.replies ?? [];

  useEffect(() => setCollapsed(resolved), [resolved]);

  return (
    <div className={resolved ? 'inline-thread resolved' : 'inline-thread'}>
      <button className="thread-header" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        <span className="thread-chevron" aria-hidden="true">
          {collapsed ? '▸' : '▾'}
        </span>
        <span>Comment on line {lineLabel(note.side, note.line)}</span>
        {resolved && <span className="badge badge-resolved">Resolved</span>}
      </button>
      {!collapsed && (
        <div className="thread-body">
          <div className="comment">
            <span className="comment-author">{note.author}</span>
            <RichText text={note.summary} />
            {note.rationale && note.rationale !== note.summary && <RichText className="comment-detail" text={note.rationale} />}
            {note.explainer && <SectionLink anchor={note.explainer} />}
          </div>
          {replies.map((entry) => (
            <div key={entry.id} className="comment">
              <span className="comment-author">{entry.author}</span>
              <RichText text={entry.body} />
            </div>
          ))}
          <WorkingRow noteId={note.id} />
          <CommentBox
            draftOf={replyDraft(note.id)}
            placeholder="Reply"
            submitLabel="Reply"
            autoFocus={false}
            onSubmit={(body) => replyToThread(note.id, body)}
            extra={<button onClick={() => resolveThread(note.id, !resolved)}>{resolved ? 'Reopen' : 'Resolve'}</button>}
          />
        </div>
      )}
    </div>
  );
};

export const renderThread = (note: Note) => <InlineThread key={note.id} note={note} />;

export const OutdatedComments =({ comments }: { comments: readonly Note[] }) => (
  <div className="outdated-comments">
    {comments.map((note) => (
      <div key={note.id} className="outdated-comment">
        <div className="outdated-label">
          <span className="badge badge-outdated">Outdated</span>
          <span className="outdated-location">
            {note.side === 'deletions' ? 'old ' : ''}line {note.line} is no longer in the diff
          </span>
        </div>
        <InlineThread note={note} />
      </div>
    ))}
  </div>
);

const InlineComposer = ({
  draftOf,
  side,
  line,
  onSubmit,
  onCancel,
}: {
  draftOf: string;
  side: LineSide;
  line: number;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}) => (
  <div className="inline-thread composing">
    <div className="thread-header static">Comment on line {lineLabel(side, line)}</div>
    <div className="thread-body">
      <CommentBox
        draftOf={draftOf}
        placeholder="Leave a comment"
        submitLabel="Comment"
        autoFocus
        onSubmit={onSubmit}
        onCancel={onCancel}
      />
    </div>
  </div>
);

const NoteCard = ({
  note,
  top,
  active,
  onFocus,
  measureRef,
}: {
  note: Note;
  top: number;
  active: boolean;
  onFocus: (id: string) => void;
  measureRef: (id: string, element: HTMLElement | null) => void;
}) => (
  <article
    ref={(element) => measureRef(note.id, element)}
    className={active ? 'note active' : 'note'}
    style={{ top }}
    onMouseEnter={() => onFocus(note.id)}
    onClick={() => onFocus(note.id)}
  >
    <header>
      <span className="note-author">{note.author}</span>
      <span className="note-line">
        {note.side === 'deletions' ? 'L' : 'R'}
        {note.line}
      </span>
    </header>
    <h4>{note.summary}</h4>
    {note.rationale && note.rationale !== note.summary && <RichText text={note.rationale} />}
    {note.explainer && <SectionLink anchor={note.explainer} />}
    <button
      className="annotation-comment"
      onClick={(event) => {
        event.stopPropagation();
        toComment(note.id);
      }}
    >
      Comment
    </button>
  </article>
);

const countOf = (diagnostics: readonly Diagnostic[], severity: Diagnostic['severity']) =>
  diagnostics.filter((diagnostic) => diagnostic.severity === severity).length;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const FileDiagnostics = ({ path, sectionRef }: { path: string; sectionRef: { readonly current: HTMLElement | null } }) => {
  const diagnostics = useDiagnostics(path);
  useSquiggles(sectionRef, `diff:${path}`, diagnostics);

  const errors = countOf(diagnostics, 'error');
  const warnings = countOf(diagnostics, 'warning');

  return (
    <>
      {errors > 0 && <span className="problem-count error">{plural(errors, 'error')}</span>}
      {warnings > 0 && <span className="problem-count warning">{plural(warnings, 'warning')}</span>}
    </>
  );
};

export const FileSection = memo(function FileSection({
  file,
  notes,
  diffStyle,
  palette,
  showNotes,
  showComments,
  collapsed,
  viewed,
  activeNote,
  selection,
  pinned,
  onToggle,
  releaseSelection,
  onViewed,
  onFocusNote,
  cursorAt,
  unread,
  readLines,
  changedLines,
  composeRequest,
  onLineClick,
}: {
  file: FilePatch;
  notes: readonly Note[];
  diffStyle: 'split' | 'unified';
  palette: PaletteName;
  showNotes: boolean;
  showComments: boolean;
  collapsed: boolean;
  viewed: boolean;
  activeNote: string | null;
  selection: { start: number; end: number; side: 'additions' | 'deletions' } | null;
  pinned: boolean;
  onToggle: (path: string) => void;
  releaseSelection: () => void;
  onViewed: (file: FilePatch, viewed: boolean) => void;
  onFocusNote: (id: string) => void;
  cursorAt: Point | null | undefined;
  unread: string;
  readLines: number;
  changedLines: number;
  composeRequest: ComposeRequest | null;
  onLineClick: (path: string, at: Point) => void;
}) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const [placements, setPlacements] = useState<readonly Placement[]>([]);
  const [composer, setComposer] = useState<Composer | null>(null);
  const annotations = useMemo(() => notes.filter((note) => !isComment(note)), [notes]);
  const allComments = useMemo(() => notes.filter(isComment), [notes]);
  const comments = useMemo(
    () => allComments.filter((note) => isLineInDiff(file.patch, note.side, note.line)),
    [allComments, file.patch],
  );
  const outdatedComments = useMemo(
    () => allComments.filter((note) => !isLineInDiff(file.patch, note.side, note.line)),
    [allComments, file.patch],
  );
  const [near, setNear] = useState(false);
  const bodyHeight = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const mounted = near || pinned;

  useEffect(() => {
    const section = sectionRef.current;
    if (section === null) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry === undefined) return;
        if (!entry.isIntersecting && bodyRef.current) bodyHeight.current = bodyRef.current.offsetHeight;
        setNear(entry.isIntersecting);
      },
      { root: section.closest('main'), rootMargin: '1800px 0px' },
    );
    observer.observe(section);

    return () => observer.disconnect();
  }, []);

  const estimatedHeight = bodyHeight.current ?? Math.max(80, (file.additions + file.deletions + 12) * 20);

  const holdsSelection = useRef(selection !== null);
  holdsSelection.current = selection !== null;

  useEffect(() => {
    if (composeRequest === null) return;

    setComposer({ side: composeRequest.side, line: composeRequest.line });
  }, [composeRequest]);

  const unreadCells = useMemo(() => new Set(unread === '' ? [] : unread.split(' ')), [unread]);

  useEffect(() => {
    const section = sectionRef.current;
    if (section === null) return;
    if (collapsed || !mounted) return;

    return watchShadow(section, () => markUnread(section, unreadCells));
  }, [unreadCells, collapsed, mounted, diffStyle]);

  const cursorSelection =
    cursorAt === undefined || cursorAt === null ? null : { start: cursorAt.line, end: cursorAt.line, side: cursorAt.side };

  const diffOptions = useMemo(
    () => ({
      diffStyle,
      theme: palette,
      themeType: 'dark' as const,
      disableFileHeader: true,
      overflow: 'wrap' as const,
      lineDiffType: 'word-alt' as const,
      diffIndicators: 'classic' as const,
      unsafeCSS: diffCss(palettes[palette]),
      hunkSeparators: 'line-info' as const,
      expansionLineCount: 20,
      loadDiffFiles: () => loadSides(file),
      ...tokenHandlers(file.path),
      enableGutterUtility: true,
      onLineEnter: (line: { numberColumn: boolean }) => {
        if (line.numberColumn && holdsSelection.current) releaseSelection();
      },
      onGutterUtilityClick: (range: { end: number; side?: 'additions' | 'deletions' }) =>
        setComposer({ side: range.side === 'deletions' ? 'deletions' : 'additions', line: range.end }),
      onLineClick: (line: { lineNumber: number; annotationSide: 'additions' | 'deletions' }) =>
        onLineClick(file.path, { side: line.annotationSide, line: line.lineNumber }),
    }),
    [diffStyle, palette, file, releaseSelection, onLineClick],
  );

  const composerDraft = composer === null ? null : threadDraft(file.path, composer.side, composer.line);

  const composerView =
    composer === null || composerDraft === null ? null : (
      <InlineComposer
        key={composerDraft}
        draftOf={composerDraft}
        side={composer.side}
        line={composer.line}
        onCancel={() => setComposer(null)}
        onSubmit={(body) => {
          startThread({ filePath: file.path, side: composer.side, line: composer.line, body });
          setComposer(null);
        }}
      />
    );

  const lineAnnotations = useMemo(
    (): LineMark[] => [
      ...(showComments
        ? oldestFirst(comments).map((note) => ({
            side: note.side,
            lineNumber: note.line,
            metadata: { id: note.id, type: 'comment' as const },
          }))
        : []),
      ...(showNotes
        ? annotations.map((note) => ({
            side: note.side,
            lineNumber: note.line,
            metadata: { id: note.id, type: 'anchor' as const },
          }))
        : []),
      ...(composer === null
        ? []
        : [{ side: composer.side, lineNumber: composer.line, metadata: { id: COMPOSER, type: 'composer' as const } }]),
    ],
    [annotations, comments, showNotes, showComments, composer],
  );

  const measureRef = useCallback((id: string, element: HTMLElement | null) => {
    if (element) cards.current.set(id, element);
    else cards.current.delete(id);
  }, []);

  const layout = useCallback(() => {
    const section = sectionRef.current;
    const column = columnRef.current;
    if (section === null || column === null) return;

    const columnTop = column.getBoundingClientRect().top;
    const anchorTop = (id: string) => {
      const anchor = section.querySelector(`[data-note-anchor="${id}"]`);
      return anchor === null ? null : anchor.getBoundingClientRect().top - columnTop;
    };
    const heightOf = (id: string) => cards.current.get(id)?.offsetHeight ?? 64;
    const next = place(annotations, anchorTop, heightOf);

    setPlacements((current) =>
      current.length === next.length &&
      current.every((item, index) => item.id === next[index]?.id && item.top === next[index]?.top)
        ? current
        : next,
    );
  }, [annotations]);

  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (section === null || !showNotes || collapsed || !mounted) return;

    layout();

    const resize = new ResizeObserver(() => layout());
    const mutation = new MutationObserver(() => layout());
    resize.observe(section);
    mutation.observe(section, { childList: true });

    return () => {
      resize.disconnect();
      mutation.disconnect();
    };
  }, [layout, showNotes, collapsed, mounted]);

  const topOf = (id: string) => placements.find((placement) => placement.id === id)?.top ?? 0;
  const columnHeight = placements.reduce(
    (max, placement) => Math.max(max, placement.top + (cards.current.get(placement.id)?.offsetHeight ?? 64)),
    0,
  );

  return (
    <section ref={sectionRef} className="file" id={`file-${file.path}`}>
      <div className={['file-header', viewed ? 'viewed' : '', cursorAt === null ? 'cursor' : ''].join(' ').trim()}>
        <button
          className="chevron"
          aria-label={collapsed ? 'Expand file' : 'Collapse file'}
          onClick={() => onToggle(file.path)}
        >
          {collapsed ? '▸' : '▾'}
        </button>
        <DiffStat additions={file.additions} deletions={file.deletions} />
        <span className="file-path" onClick={() => onToggle(file.path)}>
          {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
        </span>
        <button
          className="icon-button"
          title="Copy path"
          onClick={() => void navigator.clipboard.writeText(file.path)}
        >
          ⧉
        </button>
        {file.status !== 'modified' && <span className={`badge badge-${file.status}`}>{file.status}</span>}
        <span className="spacer" />
        {mounted && <FileDiagnostics path={file.path} sectionRef={sectionRef} />}
        {allComments.length > 0 && (
          <span className="note-count">
            {allComments.length} {allComments.length === 1 ? 'comment' : 'comments'}
          </span>
        )}
        {annotations.length > 0 && <span className="note-count">{annotations.length} notes</span>}
        {changedLines > 0 && (
          <span
            className={readLines === changedLines ? 'read-count done' : 'read-count'}
            title="Changed lines that were on screen long enough to read"
          >
            read {readLines}/{changedLines}
          </span>
        )}
        <label className={viewed ? 'viewed-toggle checked' : 'viewed-toggle'}>
          <input
            type="checkbox"
            checked={viewed}
            onChange={(event) => onViewed(file, event.target.checked)}
          />
          Viewed
        </label>
      </div>
      {!collapsed && showComments && outdatedComments.length > 0 && (
        <OutdatedComments comments={outdatedComments} />
      )}
      {!collapsed && !mounted && <div className="file-placeholder" style={{ height: estimatedHeight }} />}
      {!collapsed && mounted && (
        <div ref={bodyRef} className={showNotes ? 'file-body with-notes' : 'file-body'}>
          <div className="diff">
            <PatchDiff
              patch={file.patch}
              disableWorkerPool
              options={diffOptions}
              lineAnnotations={lineAnnotations}
              selectedLines={selection ?? cursorSelection}
              renderAnnotation={(annotation) => {
                const { id, type } = annotation.metadata;
                const comment = comments.find((note) => note.id === id);

                if (type === 'composer') return composerView;
                if (type === 'comment') return comment === undefined ? null : renderThread(comment);

                return (
                  <div
                    className={id === activeNote ? 'anchor active' : 'anchor'}
                    data-note-anchor={id}
                    onClick={() => onFocusNote(id)}
                  />
                );
              }}
            />
          </div>
          {showNotes && (
            <div ref={columnRef} className="notes-column" style={{ minHeight: columnHeight }}>
              {annotations.map((note) => (
                <NoteCard
                  key={note.id}
                  note={note}
                  top={topOf(note.id)}
                  active={note.id === activeNote}
                  onFocus={onFocusNote}
                  measureRef={measureRef}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
