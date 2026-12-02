import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

import { NodeHttpServer } from '@effect/platform-node';
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  PubSub,
  Ref,
  Schedule,
  Stream,
  SubscriptionRef,
} from 'effect';
import { HttpRouter } from 'effect/http';
import { RpcSerialization, RpcServer } from 'effect/rpc';

import { Git } from '../git.js';
import type { Working } from '../protocol.js';
import { announce, fileWithin, pathnameOf } from '../server.js';
import { addCard, addPr } from './actions.js';
import { FeedHome } from './home.js';
import {
  type Anchor,
  type CardId,
  type FeedEvent,
  type FeedEventKind,
  type FeedPr,
  FeedRpcs,
  type FeedThread,
  type FeedSnapshot,
  FeedUnsaved,
  type LeftReason,
  type PrRef,
  type Reaction,
  type ThreadId,
  isOpen,
  reactionText,
} from './protocol.js';
import { Pulls, type PullView } from './pulls.js';
import { Feed, FeedUnwritable, type Located } from './store.js';

export class FeedOptions extends Context.Service<
  FeedOptions,
  { readonly port: number; readonly host: string; readonly pollEvery: Duration.Duration }
>()('sidediff/feed/FeedOptions') {}

const AGENT = 'agent';

const WORKING_LIMIT = Duration.minutes(15);

const awaitsAgent = (event: FeedEvent) => event.author !== AGENT && event.kind !== 'resolved';

const lastAuthor = (thread: FeedThread) => thread.replies.at(-1)?.author ?? thread.author;

const stillWaiting = (prs: readonly FeedPr[], id: string) =>
  prs.some((pr) => pr.threads.some((thread) => thread.id === id && !thread.resolved && lastAuthor(thread) !== AGENT));

const leaveReason = (view: PullView): LeftReason | undefined => {
  if (view.state === 'merged') return 'merged';
  if (view.state === 'closed') return 'closed';

  return view.approved ? 'approved' : undefined;
};

const saving = <A, E, R>(effect: Effect.Effect<A, E | FeedUnwritable, R>) =>
  effect.pipe(
    Effect.catchIf(
      (error): error is FeedUnwritable => error instanceof FeedUnwritable,
      (error) => Effect.fail(new FeedUnsaved({ reason: error.message })),
    ),
  );

export class FeedDesk extends Context.Service<
  FeedDesk,
  {
    readonly snapshots: Stream.Stream<FeedSnapshot>;
    readonly startThread: (input: {
      readonly ref: PrRef;
      readonly card: CardId;
      readonly anchor: Anchor | undefined;
      readonly body: string;
    }) => ReturnType<Context.Service.Shape<typeof Feed>['startThread']>;
    readonly reply: (
      id: ThreadId,
      body: string,
      author: string | undefined,
    ) => ReturnType<Context.Service.Shape<typeof Feed>['reply']>;
    readonly resolve: (
      id: ThreadId,
      resolved: boolean,
      author: string | undefined,
    ) => ReturnType<Context.Service.Shape<typeof Feed>['resolve']>;
    readonly react: (ref: PrRef, card: CardId, reaction: Reaction) => ReturnType<Context.Service.Shape<typeof Feed>['react']>;
    readonly threads: (after: number | undefined) => Stream.Stream<readonly FeedEvent[]>;
    readonly setWorking: (id: ThreadId, status: string | undefined, done: boolean) => Effect.Effect<void>;
  }
>()('sidediff/feed/FeedDesk') {
  static readonly layer = Layer.effect(
    FeedDesk,
    Effect.gen(function* () {
      const feed = yield* Feed;
      const pulls = yield* Pulls;
      const git = yield* Git;
      const options = yield* FeedOptions;

      const reviewer = yield* git.run('/', ['config', '--global', 'user.name']).pipe(
        Effect.map((name) => name.trim()),
        Effect.map((name) => (name === '' ? 'reviewer' : name)),
        Effect.orElseSucceed(() => 'reviewer'),
      );

      const working = yield* SubscriptionRef.make<readonly Working[]>([]);

      const startWorking = (id: string, status: string | undefined) =>
        Effect.flatMap(DateTime.now, (now) =>
          SubscriptionRef.update(working, (current) => {
            const since = current.find((entry) => entry.noteId === id)?.since ?? DateTime.formatIso(now);
            const entry: Working = status === undefined ? { noteId: id, since } : { noteId: id, since, status };

            return [...current.filter((other) => other.noteId !== id), entry];
          }),
        );

      const stopWorking = (id: string) =>
        SubscriptionRef.update(working, (current) =>
          current.some((entry) => entry.noteId === id) ? current.filter((entry) => entry.noteId !== id) : current,
        );

      const isFresh = (now: DateTime.Utc) => (entry: Working) =>
        DateTime.toEpochMillis(now) - Date.parse(entry.since) < Duration.toMillis(WORKING_LIMIT);

      yield* DateTime.now.pipe(
        Effect.flatMap((now) =>
          SubscriptionRef.update(working, (current) =>
            current.every(isFresh(now)) ? current : current.filter(isFresh(now)),
          ),
        ),
        Effect.repeat(Schedule.spaced(Duration.seconds(30))),
        Effect.forkScoped,
      );

      const checkPull = (ref: PrRef) =>
        pulls.view(ref).pipe(
          Effect.flatMap((view) => {
            const reason = leaveReason(view);
            return reason === undefined ? Effect.void : Effect.asVoid(feed.leave(ref, reason));
          }),
          Effect.catch((error) => Effect.logDebug('[feed] could not check', ref, error.message)),
        );

      yield* feed.list.pipe(
        Effect.flatMap((prs) =>
          Effect.forEach(prs.filter(isOpen), (pr) => checkPull(pr.ref), { concurrency: 4, discard: true }),
        ),
        Effect.repeat(Schedule.spaced(options.pollEvery)),
        Effect.delay(options.pollEvery),
        Effect.forkScoped,
      );

      const events = yield* Ref.make<readonly FeedEvent[]>([]);
      const published = yield* PubSub.unbounded<FeedEvent>();

      const record = Effect.fnUntraced(function* (kind: FeedEventKind, at: Located, author: string, body: string) {
        const now = DateTime.formatIso(yield* DateTime.now);
        const event = yield* Ref.modify(events, (all) => {
          const next: FeedEvent = {
            seq: all.length + 1,
            kind,
            threadId: at.thread.id,
            pr: at.pr.ref,
            card: at.card.id,
            ...(at.card.kind === 'code' ? { file: at.card.file } : {}),
            ...(at.thread.anchor === undefined ? {} : { side: at.thread.anchor.side, line: at.thread.anchor.line }),
            author,
            body,
            at: now,
          };
          return [next, [...all, next]];
        });

        yield* PubSub.publish(published, event);

        return at;
      });

      const startThread = Effect.fn('FeedDesk.startThread')(function* (input: {
        readonly ref: PrRef;
        readonly card: CardId;
        readonly anchor: Anchor | undefined;
        readonly body: string;
      }) {
        const at = yield* feed.startThread({ ...input, author: reviewer });

        return yield* record('thread', at, reviewer, input.body);
      });

      const reply = Effect.fn('FeedDesk.reply')(function* (id: ThreadId, body: string, author: string | undefined) {
        const who = author ?? reviewer;
        const at = yield* feed.reply(id, who, body);
        if (who === AGENT) yield* stopWorking(id);

        return yield* record('reply', at, who, body);
      });

      const resolve = Effect.fn('FeedDesk.resolve')(function* (id: ThreadId, resolved: boolean, author: string | undefined) {
        const who = author ?? reviewer;
        const at = yield* feed.resolve(id, resolved);
        yield* stopWorking(id);

        return yield* record(resolved ? 'resolved' : 'reopened', at, who, '');
      });

      const react = Effect.fn('FeedDesk.react')(function* (ref: PrRef, card: CardId, reaction: Reaction) {
        const at = yield* feed.react(ref, card, reaction, reviewer);

        return yield* record('reaction', at, reviewer, reactionText[reaction]);
      });

      const threads = (after: number | undefined) =>
        Stream.unwrap(
          Effect.map(Ref.get(events), (all) => {
            const since = after ?? all.length;
            const pending = all.filter((event) => event.seq > since);
            const live = Stream.fromPubSub(published).pipe(
              Stream.filter((event) => event.seq > since),
              Stream.map((event) => [event]),
            );
            const delivered = pending.length > 0 ? Stream.concat(Stream.make(pending), live) : live;

            return delivered.pipe(
              Stream.tap((batch) =>
                Effect.flatMap(feed.list, (prs) =>
                  Effect.forEach(
                    batch.filter((event) => awaitsAgent(event) && stillWaiting(prs, event.threadId)),
                    (event) => startWorking(event.threadId, undefined),
                    { discard: true },
                  ),
                ),
              ),
            );
          }),
        );

      const snapshots = Stream.zipLatestAll(feed.changes, SubscriptionRef.changes(working)).pipe(
        Stream.map(([prs, busy]): FeedSnapshot => ({ prs: prs.filter(isOpen), working: busy, reviewer })),
      );

      return FeedDesk.of({
        snapshots,
        startThread,
        reply,
        resolve,
        react,
        threads,
        setWorking: (id, status, done) => (done ? stopWorking(id) : startWorking(id, status)),
      });
    }),
  );
}

const RpcHandlers = FeedRpcs.toLayer(
  Effect.gen(function* () {
    const feed = yield* Feed;
    const desk = yield* FeedDesk;
    const context = yield* Effect.context<Feed | Pulls | FeedHome>();

    const withServices = <A, E>(effect: Effect.Effect<A, E, Feed | Pulls | FeedHome>) =>
      Effect.provideContext(effect, context);

    const thread = (at: Located) => at.thread;

    return FeedRpcs.of({
      Snapshots: () => desk.snapshots,
      ListPrs: () => feed.list,
      AddPr: ({ ref, repoDir }) => addPr(ref, repoDir).pipe(saving, withServices),
      SetSummary: ({ ref, summary }) => feed.setSummary(ref, summary).pipe(saving),
      AddCard: ({ ref, card }) => addCard(ref, card).pipe(saving, withServices),
      RemoveCard: ({ ref, card }) => feed.removeCard(ref, card).pipe(saving),
      Done: ({ ref }) => feed.leave(ref, 'done').pipe(saving),
      StartThread: ({ ref, card, anchor, body }) =>
        desk.startThread({ ref, card, anchor, body }).pipe(Effect.map(thread), saving),
      Reply: ({ threadId, body, author }) => desk.reply(threadId, body, author).pipe(Effect.map(thread), saving),
      Resolve: ({ threadId, resolved, author }) =>
        desk.resolve(threadId, resolved, author).pipe(Effect.map(thread), saving),
      React: ({ ref, card, reaction }) => desk.react(ref, card, reaction).pipe(Effect.map(thread), saving),
      Threads: ({ after }) => desk.threads(after),
      SetWorking: ({ threadId, status, done }) => desk.setWorking(threadId, status, done),
    });
  }),
);

const webRoot = fileURLToPath(new URL('../web', import.meta.url));

const FeedPage = HttpRouter.add('GET', '/*', (request) => {
  const pathname = pathnameOf(request);

  return fileWithin(webRoot, pathname === '/' ? 'feed.html' : pathname.slice(1));
});

const RpcRoute = RpcServer.layerHttp({ group: FeedRpcs, path: '/rpc', protocol: 'websocket' }).pipe(
  Layer.provide(RpcHandlers),
  Layer.provide(RpcSerialization.layerNdjson),
);

const Announce = Layer.effectDiscard(
  Effect.gen(function* () {
    const home = yield* FeedHome;
    const options = yield* FeedOptions;

    yield* announce(home.root, home.serverFile, { port: options.port, host: options.host });
  }),
);

export const feedServerLayer = (options: Context.Service.Shape<typeof FeedOptions>) =>
  HttpRouter.serve(Layer.mergeAll(RpcRoute, FeedPage), { disableListenLog: true, disableLogger: true }).pipe(
    Layer.provide(FeedDesk.layer),
    Layer.merge(Announce),
    Layer.provide(
      NodeHttpServer.layer(createServer, {
        port: options.port,
        host: options.host,
        gracefulShutdownTimeout: Duration.millis(300),
      }),
    ),
    Layer.provide(Layer.succeed(FeedOptions, options)),
  );
