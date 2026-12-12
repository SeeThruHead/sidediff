import { useAtomValue } from '@effect/atom-react';
import { AsyncResult } from 'effect/reactivity';
import { PatchDiff } from '@pierre/diffs/react';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';

import type { Card, CodeCard, FeedPr, FeedSnapshot, FeedThread, Reaction } from '../../src/feed/protocol';
import type { Side, Working } from '../../src/protocol';
import { CommentBox, WorkingStatus, lineLabel } from '../comments';
import { replyDraft, threadDraft } from '../drafts';
import { PaletteContext, RichText } from '../Markdown';
import { type PaletteName, diffCss, palettes, savedPalette, uiVars } from '../themes';
import {
  connectedAtom,
  feedAtom,
  markDone,
  react,
  replyToFeedThread,
  resolveFeedThread,
  startFeedThread,
} from './client';

const WorkingContext = createContext<readonly Working[]>([]);

const kindLabels: Readonly<Record<Card['kind'], string>> = {
  decision: 'Decision',
  finding: 'Finding',
  code: 'Code',
  note: 'Note',
};

const reactions: readonly { readonly reaction: Reaction; readonly label: string }[] = [
  { reaction: 'right', label: 'Looks right' },
  { reaction: 'weird', label: 'Looks weird' },
];

const sectionId = (pr: FeedPr) => `pr-${pr.ref.replace(/[^\w-]/g, '-')}`;

const waitingOnAgent = (thread: FeedThread) =>
  !thread.resolved && (thread.replies.at(-1)?.author ?? thread.author) !== 'agent';

const waitingOnReviewer = (thread: FeedThread) =>
  !thread.resolved && (thread.replies.at(-1)?.author ?? thread.author) === 'agent';

const FeedThreadView = ({ thread, title }: { thread: FeedThread; title: string }) => {
  const working = useContext(WorkingContext).find((entry) => entry.noteId === thread.id);
  const [collapsed, setCollapsed] = useState(thread.resolved);

  useEffect(() => setCollapsed(thread.resolved), [thread.resolved]);

  return (
    <div className={thread.resolved ? 'inline-thread resolved' : 'inline-thread'}>
      <button className="thread-header" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        <span className="thread-chevron" aria-hidden="true">
          {collapsed ? '▸' : '▾'}
        </span>
        <span>{title}</span>
        {thread.resolved && <span className="badge badge-resolved">Resolved</span>}
      </button>
      {!collapsed && (
        <div className="thread-body">
          <div className="comment">
            <span className="comment-author">{thread.author}</span>
            <RichText text={thread.body} />
          </div>
          {thread.replies.map((entry) => (
            <div key={entry.id} className="comment">
              <span className="comment-author">{entry.author}</span>
              <RichText text={entry.body} />
            </div>
          ))}
          <WorkingStatus working={working} />
          <CommentBox
            draftOf={replyDraft(thread.id)}
            placeholder="Reply"
            submitLabel="Reply"
            autoFocus={false}
            onSubmit={(body) => replyToFeedThread(thread.id, body)}
            extra={
              <button onClick={() => resolveFeedThread(thread.id, !thread.resolved)}>
                {thread.resolved ? 'Reopen' : 'Resolve'}
              </button>
            }
          />
        </div>
      )}
    </div>
  );
};

const Composer = ({
  draftOf,
  title,
  onSubmit,
  onCancel,
}: {
  draftOf: string;
  title: string;
  onSubmit: (body: string) => void;
  onCancel: () => void;
}) => (
  <div className="inline-thread composing">
    <div className="thread-header static">{title}</div>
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

const useNearViewport = () => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (element === null) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: '1200px 0px' },
    );
    observer.observe(element);

    return () => observer.disconnect();
  }, []);

  return { ref, near };
};

type Spot = { readonly side: Side; readonly line: number };

type LineMark = { side: Side; lineNumber: number; metadata: { id: string } };

const COMPOSER = 'composer';

const CodeSlice = ({ pr, card, threads }: { pr: FeedPr; card: CodeCard; threads: readonly FeedThread[] }) => {
  const palette = useContext(PaletteContext);
  const { ref, near } = useNearViewport();
  const [composer, setComposer] = useState<Spot | null>(null);
  const estimated = Math.max(60, card.patch.split('\n').length * 20);

  const options = useMemo(
    () => ({
      diffStyle: 'unified' as const,
      theme: palette,
      themeType: 'dark' as const,
      disableFileHeader: true,
      overflow: 'wrap' as const,
      lineDiffType: 'word-alt' as const,
      diffIndicators: 'classic' as const,
      unsafeCSS: diffCss(palettes[palette]),
      hunkSeparators: 'simple' as const,
      enableGutterUtility: true,
      onGutterUtilityClick: (range: { end: number; side?: Side }) =>
        setComposer({ side: range.side === 'deletions' ? 'deletions' : 'additions', line: range.end }),
    }),
    [palette],
  );

  const anchored = threads.flatMap((thread) => (thread.anchor === undefined ? [] : [{ thread, anchor: thread.anchor }]));

  const marks = useMemo(
    (): LineMark[] => [
      ...anchored.map(({ thread, anchor }) => ({ side: anchor.side, lineNumber: anchor.line, metadata: { id: thread.id } })),
      ...(composer === null ? [] : [{ side: composer.side, lineNumber: composer.line, metadata: { id: COMPOSER } }]),
    ],
    [anchored, composer],
  );

  const composerView =
    composer === null ? null : (
      <Composer
        key={threadDraft(card.id, composer.side, composer.line)}
        draftOf={threadDraft(card.id, composer.side, composer.line)}
        title={`Comment on line ${lineLabel(composer.side, composer.line)}`}
        onCancel={() => setComposer(null)}
        onSubmit={(body) => {
          startFeedThread(pr.ref, card.id, composer, body);
          setComposer(null);
        }}
      />
    );

  return (
    <div ref={ref} className="feed-code">
      {near ? (
        <PatchDiff
          patch={card.patch}
          disableWorkerPool
          options={options}
          lineAnnotations={marks}
          renderAnnotation={(mark) => {
            if (mark.metadata.id === COMPOSER) return composerView;

            const found = anchored.find(({ thread }) => thread.id === mark.metadata.id);
            if (found === undefined) return null;

            return (
              <FeedThreadView
                key={found.thread.id}
                thread={found.thread}
                title={`Comment on line ${lineLabel(found.anchor.side, found.anchor.line)}`}
              />
            );
          }}
        />
      ) : (
        <div className="feed-code-placeholder" style={{ height: estimated }} />
      )}
    </div>
  );
};

const codeLocation = (card: CodeCard) =>
  card.lines === undefined ? card.file : `${card.file}:${card.lines.start}-${card.lines.end}`;

const CardView = ({ pr, card }: { pr: FeedPr; card: Card }) => {
  const [composing, setComposing] = useState(false);
  const threads = pr.threads.filter((thread) => thread.card === card.id);
  const cardThreads = threads.filter((thread) => thread.anchor === undefined);

  return (
    <article className={`feed-card feed-card-${card.kind}`} id={card.id}>
      <header className="feed-card-header">
        <span className={`feed-kind feed-kind-${card.kind}`}>{kindLabels[card.kind]}</span>
        <h3>{card.title}</h3>
        {card.kind === 'code' && <span className="feed-card-file">{codeLocation(card)}</span>}
        {card.kind === 'finding' && card.link !== undefined && (
          <a className="feed-card-link" href={card.link} target="_blank" rel="noreferrer">
            Posted comment
          </a>
        )}
      </header>
      {card.body !== '' && <RichText className="feed-card-body" text={card.body} />}
      {card.kind === 'code' && <CodeSlice pr={pr} card={card} threads={threads} />}
      <div className="feed-card-actions">
        {reactions.map(({ reaction, label }) => (
          <button
            key={reaction}
            className={card.reaction === reaction ? `feed-reaction chosen ${reaction}` : 'feed-reaction'}
            onClick={() => react(pr.ref, card.id, reaction)}
          >
            {label}
          </button>
        ))}
        <button className="feed-reaction" onClick={() => setComposing(true)}>
          Comment
        </button>
      </div>
      {cardThreads.map((thread) => (
        <FeedThreadView key={thread.id} thread={thread} title="Comment on this card" />
      ))}
      {composing && (
        <Composer
          draftOf={`card:${card.id}`}
          title="Comment on this card"
          onCancel={() => setComposing(false)}
          onSubmit={(body) => {
            startFeedThread(pr.ref, card.id, undefined, body);
            setComposing(false);
          }}
        />
      )}
    </article>
  );
};

const PrSection = ({ pr }: { pr: FeedPr }) => (
  <section className="feed-pr" id={sectionId(pr)}>
    <header className="feed-pr-header">
      <div className="feed-pr-heading">
        <a className="feed-pr-title" href={pr.url} target="_blank" rel="noreferrer">
          {pr.title}
        </a>
        <div className="feed-pr-meta">
          <span>{pr.ref}</span>
          <span>{pr.author}</span>
          <span>
            {pr.baseRef} ← {pr.head.slice(0, 7)}
          </span>
        </div>
      </div>
      <button className="feed-done" onClick={() => markDone(pr.ref)}>
        Done
      </button>
    </header>
    {pr.summary !== undefined && pr.summary !== '' && <RichText className="feed-summary" text={pr.summary} />}
    {pr.cards.length === 0 && <p className="feed-quiet">No cards yet.</p>}
    {pr.cards.map((card) => (
      <CardView key={card.id} pr={pr} card={card} />
    ))}
  </section>
);

const IndexEntry = ({ pr }: { pr: FeedPr }) => {
  const forAgent = pr.threads.filter(waitingOnAgent).length;
  const forYou = pr.threads.filter(waitingOnReviewer).length;

  return (
    <li>
      <a href={`#${sectionId(pr)}`}>
        <span className="feed-index-title">{pr.title}</span>
        <span className="feed-index-meta">
          {pr.ref}
          {forYou > 0 && <span className="feed-index-count you">{forYou} for you</span>}
          {forAgent > 0 && <span className="feed-index-count agent">{forAgent} with agent</span>}
        </span>
      </a>
    </li>
  );
};

const Feed = ({ snapshot, connected }: { snapshot: FeedSnapshot; connected: boolean }) => {
  const [palette] = useState<PaletteName>(savedPalette);

  return (
    <PaletteContext value={palette}>
      <WorkingContext value={snapshot.working}>
        <div className="feed" style={uiVars(palettes[palette])}>
          <nav className="feed-index">
            <div className="feed-index-header">
              <strong>Review feed</strong>
              <span>{snapshot.prs.length} PRs</span>
              {!connected && <span className="feed-offline">reconnecting</span>}
            </div>
            <ol>
              {snapshot.prs.map((pr) => (
                <IndexEntry key={pr.ref} pr={pr} />
              ))}
            </ol>
          </nav>
          <main className="feed-main">
            {snapshot.prs.length === 0 && (
              <p className="feed-quiet">The inbox is empty. PRs arrive with `sidediff feed add owner/repo#n`.</p>
            )}
            {snapshot.prs.map((pr) => (
              <PrSection key={pr.ref} pr={pr} />
            ))}
          </main>
        </div>
      </WorkingContext>
    </PaletteContext>
  );
};

export const FeedApp = () => {
  const result = useAtomValue(feedAtom);
  const connected = useAtomValue(connectedAtom);
  const snapshot = AsyncResult.isSuccess(result) ? result.value : null;

  if (snapshot === null) return <div className="empty">Loading the feed…</div>;

  return <Feed snapshot={snapshot} connected={connected} />;
};
