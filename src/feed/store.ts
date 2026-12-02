import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Random,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect';

import {
  type Anchor,
  type Card,
  CardId,
  CardMissing,
  FeedPr,
  type FeedThread,
  type LeftReason,
  type Pull,
  type PrRef,
  PrNotInFeed,
  type Reaction,
  ThreadId,
  ThreadMissing,
  reactionText,
} from './protocol.js';
import { FeedHome } from './home.js';

export class FeedUnwritable extends Schema.TaggedError<FeedUnwritable>()('FeedUnwritable', {
  directory: Schema.String,
}) {
  override get message() {
    return `cannot write the feed in ${this.directory}`;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type CardDraft = DistributiveOmit<Card, 'id' | 'createdAt' | 'reaction'>;

export type Located = { readonly pr: FeedPr; readonly card: Card; readonly thread: FeedThread };

const decodePr = Schema.decodeUnknownOption(Schema.fromJsonString(FeedPr));

const hex = (value: number) => value.toString(16).padStart(8, '0');

const inOrder = (prs: readonly FeedPr[]) =>
  prs.toSorted((a, b) => a.addedAt.localeCompare(b.addedAt) || a.ref.localeCompare(b.ref));

const fileName = (ref: PrRef) => `${ref.replace('/', '~').replace('#', '~')}.json`;

const latestAt = (thread: FeedThread) => thread.replies.at(-1)?.createdAt ?? thread.createdAt;

const openCardThread = (pr: FeedPr, card: CardId) =>
  pr.threads
    .filter((thread) => thread.card === card && thread.anchor === undefined && !thread.resolved)
    .toSorted((a, b) => latestAt(b).localeCompare(latestAt(a)))
    .at(0);

const replaceThread = (pr: FeedPr, next: FeedThread): FeedPr => ({
  ...pr,
  threads: pr.threads.map((thread) => (thread.id === next.id ? next : thread)),
});

export class Feed extends Context.Service<
  Feed,
  {
    readonly list: Effect.Effect<readonly FeedPr[]>;
    readonly changes: Stream.Stream<readonly FeedPr[]>;
    readonly admit: (pull: Pull) => Effect.Effect<FeedPr, FeedUnwritable>;
    readonly setSummary: (ref: PrRef, summary: string) => Effect.Effect<FeedPr, PrNotInFeed | FeedUnwritable>;
    readonly addCard: (ref: PrRef, draft: CardDraft) => Effect.Effect<Card, PrNotInFeed | FeedUnwritable>;
    readonly removeCard: (ref: PrRef, card: CardId) => Effect.Effect<void, PrNotInFeed | CardMissing | FeedUnwritable>;
    readonly leave: (ref: PrRef, reason: LeftReason) => Effect.Effect<FeedPr, PrNotInFeed | FeedUnwritable>;
    readonly startThread: (input: {
      readonly ref: PrRef;
      readonly card: CardId;
      readonly anchor: Anchor | undefined;
      readonly author: string;
      readonly body: string;
    }) => Effect.Effect<Located, PrNotInFeed | CardMissing | FeedUnwritable>;
    readonly reply: (id: ThreadId, author: string, body: string) => Effect.Effect<Located, ThreadMissing | FeedUnwritable>;
    readonly resolve: (id: ThreadId, resolved: boolean) => Effect.Effect<Located, ThreadMissing | FeedUnwritable>;
    readonly react: (
      ref: PrRef,
      card: CardId,
      reaction: Reaction,
      author: string,
    ) => Effect.Effect<Located, PrNotInFeed | CardMissing | FeedUnwritable>;
  }
>()('sidediff/feed/Feed') {
  static readonly layer = Layer.effect(
    Feed,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* FeedHome;

      const unwritable = () => new FeedUnwritable({ directory: home.prs });

      const names = yield* fs.readDirectory(home.prs).pipe(Effect.orElseSucceed(() => []));
      const loaded = yield* Effect.forEach(
        names.filter((name) => name.endsWith('.json')),
        (name) =>
          fs.readFileString(path.join(home.prs, name)).pipe(
            Effect.map(decodePr),
            Effect.orElseSucceed(() => Option.none<FeedPr>()),
          ),
        { concurrency: 16 },
      );

      const state = yield* SubscriptionRef.make(inOrder(loaded.flatMap(Option.toArray)));

      const oneAtATime = (yield* Semaphore.make(1)).withPermits(1);

      const randomHex = Effect.map(
        Effect.all([Random.nextIntBetween(0, 0xffffffff), Random.nextIntBetween(0, 0xffffffff)]),
        ([a, b]) => `${hex(a)}${hex(b).slice(0, 4)}`,
      );

      const newCardId = Effect.map(randomHex, (value) => CardId.make(`c-${value}`));

      const newThreadId = Effect.map(randomHex, (value) => ThreadId.make(`t-${value}`));

      const newReplyId = Effect.map(randomHex, (value) => `r-${value}`);

      const now = Effect.map(DateTime.now, DateTime.formatIso);

      const save = (pr: FeedPr) =>
        fs.makeDirectory(home.prs, { recursive: true }).pipe(
          Effect.andThen(fs.writeFileString(path.join(home.prs, fileName(pr.ref)), JSON.stringify(pr))),
          Effect.mapError(unwritable),
          Effect.andThen(
            SubscriptionRef.update(state, (current) =>
              inOrder([...current.filter((other) => other.ref !== pr.ref), pr]),
            ),
          ),
        );

      const find = Effect.fnUntraced(function* (ref: PrRef) {
        const pr = (yield* SubscriptionRef.get(state)).find((found) => found.ref === ref);
        if (pr === undefined) return yield* new PrNotInFeed({ ref });

        return pr;
      });

      const cardOf = Effect.fnUntraced(function* (pr: FeedPr, card: CardId) {
        const found = pr.cards.find((other) => other.id === card);
        if (found === undefined) return yield* new CardMissing({ ref: pr.ref, card });

        return found;
      });

      const located = (pr: FeedPr, thread: FeedThread) =>
        Effect.map(Effect.orDie(cardOf(pr, thread.card)), (card): Located => ({ pr, card, thread }));

      const holding = Effect.fnUntraced(function* (id: ThreadId) {
        const found = (yield* SubscriptionRef.get(state))
          .flatMap((pr) => pr.threads.filter((thread) => thread.id === id).map((thread) => ({ pr, thread })))
          .at(0);
        if (found === undefined) return yield* new ThreadMissing({ id });

        return found;
      });

      const admit = Effect.fn('Feed.admit')(function* (pull: Pull) {
        const current = yield* SubscriptionRef.get(state);
        const existing = current.find((pr) => pr.ref === pull.ref);
        const next: FeedPr = {
          ...(existing ?? { addedAt: yield* now, cards: [], threads: [] }),
          ...pull,
          status: { state: 'open' },
        };

        yield* save(next);

        return next;
      }, oneAtATime);

      const setSummary = Effect.fn('Feed.setSummary')(function* (ref: PrRef, summary: string) {
        const pr = yield* find(ref);
        const next = { ...pr, summary };

        yield* save(next);

        return next;
      }, oneAtATime);

      const addCard = Effect.fn('Feed.addCard')(function* (ref: PrRef, draft: CardDraft) {
        const pr = yield* find(ref);
        const card: Card = { ...draft, id: yield* newCardId, createdAt: yield* now };

        yield* save({ ...pr, cards: [...pr.cards, card] });

        return card;
      }, oneAtATime);

      const removeCard = Effect.fn('Feed.removeCard')(function* (ref: PrRef, card: CardId) {
        const pr = yield* find(ref);
        yield* cardOf(pr, card);

        yield* save({
          ...pr,
          cards: pr.cards.filter((found) => found.id !== card),
          threads: pr.threads.filter((thread) => thread.card !== card),
        });
      }, oneAtATime);

      const leave = Effect.fn('Feed.leave')(function* (ref: PrRef, reason: LeftReason) {
        const pr = yield* find(ref);
        const next: FeedPr = { ...pr, status: { state: 'left', reason, at: yield* now } };

        yield* save(next);

        return next;
      }, oneAtATime);

      const openThread = Effect.fnUntraced(function* (
        pr: FeedPr,
        card: Card,
        anchor: Anchor | undefined,
        author: string,
        body: string,
      ) {
        const thread: FeedThread = {
          id: yield* newThreadId,
          card: card.id,
          ...(anchor === undefined ? {} : { anchor }),
          author,
          body,
          createdAt: yield* now,
          replies: [],
          resolved: false,
        };
        const next = { ...pr, threads: [...pr.threads, thread] };

        yield* save(next);

        return { pr: next, card, thread };
      });

      const startThread = Effect.fn('Feed.startThread')(function* (input: {
        readonly ref: PrRef;
        readonly card: CardId;
        readonly anchor: Anchor | undefined;
        readonly author: string;
        readonly body: string;
      }) {
        const pr = yield* find(input.ref);
        const card = yield* cardOf(pr, input.card);

        return yield* openThread(pr, card, input.anchor, input.author, input.body);
      }, oneAtATime);

      const appendReply = Effect.fnUntraced(function* (pr: FeedPr, thread: FeedThread, author: string, body: string) {
        const next = {
          ...thread,
          replies: [...thread.replies, { id: yield* newReplyId, author, body, createdAt: yield* now }],
        };
        const updated = replaceThread(pr, next);

        yield* save(updated);

        return yield* located(updated, next);
      });

      const reply = Effect.fn('Feed.reply')(function* (id: ThreadId, author: string, body: string) {
        const { pr, thread } = yield* holding(id);

        return yield* appendReply(pr, thread, author, body);
      }, oneAtATime);

      const resolve = Effect.fn('Feed.resolve')(function* (id: ThreadId, resolved: boolean) {
        const { pr, thread } = yield* holding(id);
        const next = { ...thread, resolved };
        const updated = replaceThread(pr, next);

        yield* save(updated);

        return yield* located(updated, next);
      }, oneAtATime);

      const react = Effect.fn('Feed.react')(function* (ref: PrRef, card: CardId, reaction: Reaction, author: string) {
        const pr = yield* find(ref);
        const found = yield* cardOf(pr, card);
        const marked: FeedPr = {
          ...pr,
          cards: pr.cards.map((other) => (other.id === card ? { ...other, reaction } : other)),
        };
        const thread = openCardThread(marked, card);
        const body = reactionText[reaction];

        return thread === undefined
          ? yield* openThread(marked, { ...found, reaction }, undefined, author, body)
          : yield* appendReply(marked, thread, author, body);
      }, oneAtATime);

      return Feed.of({
        list: SubscriptionRef.get(state),
        changes: SubscriptionRef.changes(state),
        admit,
        setSummary,
        addCard,
        removeCard,
        leave,
        startThread,
        reply,
        resolve,
        react,
      });
    }),
  );
}
