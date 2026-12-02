import { NodeSocket } from '@effect/platform-node';
import { Console, Context, Duration, Effect, FileSystem, Layer, Option, Path, Schema, SchemaTransformation, Stream } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import { RpcClient, type RpcClientError, type RpcGroup, RpcSerialization } from 'effect/rpc';

import { defined, openBrowser } from '../cli-kit.js';
import { ServerInfo, freePort, isAlive } from '../server.js';
import { awaitFirst } from '../wait.js';
import { addCard, addPr } from './actions.js';
import { FeedHome } from './home.js';
import {
  type Card,
  CardId,
  CardInput,
  CardKind,
  type FeedEvent,
  type FeedPr,
  FeedRpcs,
  type FeedThread,
  LineRange,
  PrRefInput,
  type ThreadId,
  isOpen,
} from './protocol.js';
import { Pulls } from './pulls.js';
import { feedServerLayer } from './server.js';
import { Feed } from './store.js';

export class NoFeedServer extends Schema.TaggedError<NoFeedServer>()('NoFeedServer', {}) {
  override get message() {
    return 'no sidediff feed is running; start it with `sidediff feed`';
  }
}

class BodyUnreadable extends Schema.TaggedError<BodyUnreadable>()('BodyUnreadable', { file: Schema.String }) {
  override get message() {
    return `cannot read ${this.file}`;
  }
}

class SomeNotAdded extends Schema.TaggedError<SomeNotAdded>()('SomeNotAdded', {
  failed: Schema.Int,
  total: Schema.Int,
}) {
  override get message() {
    return `${this.failed} of ${this.total} pull requests were not added`;
  }
}

class CodeCardNeedsFile extends Schema.TaggedError<CodeCardNeedsFile>()('CodeCardNeedsFile', {}) {
  override get message() {
    return 'a code card shows part of the diff: pass --file <path> (and --lines a-b for part of it)';
  }
}

export class FeedClient extends Context.Service<
  FeedClient,
  RpcClient.RpcClient<RpcGroup.Rpcs<typeof FeedRpcs>, RpcClientError.RpcClientError>
>()('sidediff/feed/FeedClient') {
  static readonly layer = Layer.effect(FeedClient, RpcClient.make(FeedRpcs)).pipe(
    Layer.provide(RpcClient.layerProtocolSocket()),
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* FeedHome;

          const info = yield* fs.readFileString(home.serverFile).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerInfo))),
            Effect.mapError(() => new NoFeedServer()),
          );
          if (!(yield* isAlive(info.pid))) return yield* new NoFeedServer();

          return NodeSocket.layerWebSocket(`ws://${info.host}:${info.port}/rpc`);
        }),
      ),
    ),
    Layer.provide(RpcSerialization.layerNdjson),
  );
}

const withFeed = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, FeedClient.layer);

const LocalFeed = Layer.mergeAll(Feed.layer, Pulls.layer);

const feedOr = <A, E1, E2, R>(
  remote: (client: Context.Service.Shape<typeof FeedClient>) => Effect.Effect<A, E1 | RpcClientError.RpcClientError>,
  local: Effect.Effect<A, E2, R>,
) =>
  FeedClient.use(remote).pipe(
    withFeed,
    Effect.catchTag(['NoFeedServer', 'RpcClientError'], () => Effect.provide(local, LocalFeed)),
  );

const LinesInput = Schema.String.check(Schema.isPattern(/^\d+(?:-\d+)?$/)).pipe(
  Schema.decodeTo(
    LineRange,
    SchemaTransformation.transform({
      decode: (text) => {
        const [start = '', end = start] = text.split('-');
        return { start: Number(start), end: Number(end) };
      },
      encode: (range) => `${range.start}-${range.end}`,
    }),
  ),
);

const decodePr = Schema.decodeUnknownEffect(PrRefInput);

const prArgument = Argument.String('pr').pipe(Argument.withDescription('owner/repo#number or the pull request URL'));

const optionalText = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional, Flag.map(Option.getOrUndefined));

const readBody = Effect.fnUntraced(function* (text: string | undefined, file: string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const fromFile =
    file === undefined ? '' : yield* fs.readFileString(file).pipe(Effect.mapError(() => new BodyUnreadable({ file })));

  return [text ?? '', fromFile.trim()].filter((part) => part !== '').join('\n\n');
});

const waitingOnAgent = (thread: FeedThread) =>
  !thread.resolved && (thread.replies.at(-1)?.author ?? thread.author) !== 'agent';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const prLine = (pr: FeedPr) =>
  [
    pr.ref,
    pr.title,
    plural(pr.cards.length, 'card'),
    `${pr.threads.filter(waitingOnAgent).length} waiting on you`,
    ...(isOpen(pr) ? [] : [`left: ${pr.status.state === 'left' ? pr.status.reason : ''}`]),
  ].join('  ');

const serveFeed = Command.make(
  'feed',
  {
    port: Flag.Int('port').pipe(Flag.withDefault(4970)),
    host: Flag.String('host').pipe(Flag.withDefault('127.0.0.1')),
    open: Flag.Boolean('open').pipe(Flag.withDefault(true)),
    pollEvery: Flag.Int('poll-every').pipe(
      Flag.withDefault(300),
      Flag.withDescription('seconds between checks that drop approved, merged and closed PRs'),
    ),
  },
  ({ port, host, open, pollEvery }) =>
    Effect.gen(function* () {
      const chosen = yield* freePort(port, host);
      const url = `http://${host}:${chosen}`;

      yield* Layer.launch(
        feedServerLayer({ port: chosen, host, pollEvery: Duration.seconds(pollEvery) }).pipe(
          Layer.provide(LocalFeed),
          Layer.merge(
            Layer.effectDiscard(
              Effect.andThen(Console.log(`sidediff feed: ${url}`), open ? openBrowser(url) : Effect.void),
            ),
          ),
        ),
      );
    }),
);

const add = Command.make(
  'add',
  {
    prs: prArgument.pipe(Argument.variadic({ min: 1 })),
    repoDir: optionalText('repo-dir', 'fetch into this clone of the repository instead of sidediff\'s own cache'),
  },
  ({ prs, repoDir }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = repoDir === undefined ? undefined : path.resolve(repoDir);
      const refs = yield* Effect.forEach(prs, (pr) => decodePr(pr));

      const added = yield* Effect.forEach(
        refs,
        (ref) =>
          feedOr((client) => client.AddPr({ ref, ...defined({ repoDir: dir }) }), addPr(ref, dir)).pipe(
            Effect.flatMap((pr) =>
              Console.log(`added ${pr.ref}: ${pr.title} (head ${pr.head.slice(0, 7)}, base ${pr.baseRef})`),
            ),
            Effect.as(true),
            Effect.catch((error) =>
              Console.error(error.message.startsWith(ref) ? error.message : `${ref}: ${error.message}`).pipe(
                Effect.as(false),
              ),
            ),
          ),
        { concurrency: 4 },
      );
      const failed = added.filter((ok) => !ok).length;
      if (failed > 0) return yield* new SomeNotAdded({ failed, total: refs.length });
    }),
).pipe(Command.withDescription('add pull requests to the inbox; sidediff fetches each head and its merge-base with the base branch'));

const list = Command.make(
  'list',
  { json: Flag.Boolean('json').pipe(Flag.withDefault(false)), all: Flag.Boolean('all').pipe(Flag.withDefault(false)) },
  ({ json, all }) =>
    Effect.gen(function* () {
      const prs = yield* feedOr((client) => client.ListPrs(), Feed.use((feed) => feed.list));
      const shown = prs.filter((pr) => all || isOpen(pr));

      if (json) return yield* Console.log(JSON.stringify(shown, null, 2));
      if (shown.length === 0) return yield* Console.log('the inbox is empty');

      yield* Effect.forEach(shown, (pr) => Console.log(prLine(pr)), { discard: true });
    }),
).pipe(Command.withDescription('list the PRs in the inbox (--all includes the ones that left)'));

const summary = Command.make(
  'summary',
  {
    pr: prArgument,
    text: Argument.String('text').pipe(Argument.variadic({ min: 0 })),
    bodyFile: optionalText('body-file', 'read the summary (markdown) from this file'),
  },
  ({ pr, text, bodyFile }) =>
    Effect.gen(function* () {
      const ref = yield* decodePr(pr);
      const body = yield* readBody(text.length === 0 ? undefined : text.join(' '), bodyFile);

      yield* feedOr((client) => client.SetSummary({ ref, summary: body }), Feed.use((feed) => feed.setSummary(ref, body)));
      yield* Console.log(`summary set on ${ref}`);
    }),
).pipe(Command.withDescription('set the short summary shown at the top of a PR'));

const cardLabel = (card: Card) => (card.kind === 'code' ? `code: ${card.file}${card.lines === undefined ? '' : `:${card.lines.start}-${card.lines.end}`}` : card.kind);

const cardAdd = Command.make(
  'add',
  {
    pr: prArgument,
    kind: Flag.Literals('kind', CardKind.literals).pipe(
      Flag.withDescription('decision (a choice the author made, to audit), finding (already posted), code (part of the diff) or note'),
    ),
    title: Flag.String('title'),
    body: optionalText('body', 'markdown body'),
    bodyFile: optionalText('body-file', 'read the markdown body from this file'),
    file: optionalText('file', 'code card: the file in the PR'),
    lines: optionalText('lines', 'code card: new-side line range a-b (or one line)'),
    link: optionalText('link', 'finding card: the GitHub comment it was posted as'),
  },
  ({ pr, kind, title, body, bodyFile, file, lines, link }) =>
    Effect.gen(function* () {
      const ref = yield* decodePr(pr);
      if (kind === 'code' && file === undefined) return yield* new CodeCardNeedsFile();

      const text = yield* readBody(body, bodyFile);
      const range = lines === undefined ? undefined : yield* Schema.decodeUnknownEffect(LinesInput)(lines);
      const input = yield* Schema.decodeUnknownEffect(CardInput)(
        defined({ kind, title, body: text, file, lines: range, link }),
      );
      const card = yield* feedOr((client) => client.AddCard({ ref, card: input }), addCard(ref, input));

      yield* Console.log(`added card ${card.id} (${cardLabel(card)}) to ${ref}`);
    }),
).pipe(Command.withDescription('add a card to a PR in the feed'));

const cardRemove = Command.make(
  'rm',
  { pr: prArgument, id: Argument.String('card') },
  ({ pr, id }) =>
    Effect.gen(function* () {
      const ref = yield* decodePr(pr);
      const card = yield* Schema.decodeUnknownEffect(CardId)(id);

      yield* feedOr((client) => client.RemoveCard({ ref, card }), Feed.use((feed) => feed.removeCard(ref, card)));
      yield* Console.log(`removed ${card} and its threads from ${ref}`);
    }),
).pipe(Command.withDescription('remove a card and its threads'));

const card = Command.make('card').pipe(
  Command.withDescription('cards on a PR: decision, finding, code, note'),
  Command.withSubcommands([cardAdd, cardRemove]),
);

const done = Command.make('done', { pr: prArgument }, ({ pr }) =>
  Effect.gen(function* () {
    const ref = yield* decodePr(pr);

    yield* feedOr((client) => client.Done({ ref }), Feed.use((feed) => feed.leave(ref, 'done')));
    yield* Console.log(`${ref} left the inbox`);
  }),
).pipe(Command.withDescription('take a PR out of the inbox (the page has a Done button for this)'));

export const feedCommand = serveFeed.pipe(
  Command.withDescription(
    'serve the review feed: every PR in the inbox on one page, with cards the agent writes and threads the reviewer answers',
  ),
  Command.withSubcommands([add, list, summary, card, done]),
);

const where = (event: FeedEvent) =>
  [event.pr, event.card, ...(event.file === undefined ? [] : [`${event.file}${event.line === undefined ? '' : `:${event.line}`}`])].join(' ');

export const feedEventLine = (event: FeedEvent) =>
  `${event.seq}\t${event.kind}\t${event.threadId}\t${where(event)}\t${event.author}: ${event.body}`;

export const feedThreads = (after: number | undefined, wait: number, all: boolean) =>
  Effect.gen(function* () {
    const client = yield* FeedClient;

    const next = yield* awaitFirst(
      client.Threads(after === undefined ? {} : { after }).pipe(
        Stream.map((batch) => batch.filter((event) => all || event.author !== 'agent')),
        Stream.filter((batch) => batch.length > 0),
      ),
      wait,
    );

    yield* Effect.forEach(Option.getOrElse(next, () => []), (event) => Console.log(feedEventLine(event)), {
      discard: true,
    });
  }).pipe(withFeed);

export const feedReply = (id: ThreadId, body: string, author: string) =>
  FeedClient.use((client) => client.Reply({ threadId: id, body, author })).pipe(
    Effect.flatMap((thread) => Console.log(`replied on ${thread.id} (${thread.replies.length} replies)`)),
    withFeed,
  );

export const feedResolve = (id: ThreadId, resolved: boolean) =>
  FeedClient.use((client) => client.Resolve({ threadId: id, resolved, author: 'agent' })).pipe(
    Effect.flatMap((thread) => Console.log(`${thread.id} ${thread.resolved ? 'resolved' : 'reopened'}`)),
    withFeed,
  );

export const feedWorking = (id: ThreadId, status: string | undefined, done: boolean) =>
  FeedClient.use((client) => client.SetWorking({ threadId: id, done, ...defined({ status }) })).pipe(
    Effect.andThen(Console.log(done ? `${id} no longer working` : `${id} working`)),
    withFeed,
  );

const anchorLabel = (thread: FeedThread) =>
  thread.anchor === undefined ? '' : ` line ${thread.anchor.side === 'deletions' ? 'L' : 'R'}${thread.anchor.line}`;

export const feedThread = (id: ThreadId) =>
  Effect.gen(function* () {
    const prs = yield* feedOr((client) => client.ListPrs(), Feed.use((feed) => feed.list));
    const found = prs.flatMap((pr) => pr.threads.filter((thread) => thread.id === id).map((thread) => ({ pr, thread }))).at(0);
    if (found === undefined) return yield* Console.error(`no feed thread ${id}`);

    const { pr, thread } = found;
    const card = pr.cards.find((other) => other.id === thread.card);
    const label = card === undefined ? thread.card : `${card.id} (${cardLabel(card)}) "${card.title}"`;

    yield* Console.log(`${pr.ref}  card ${label}${anchorLabel(thread)}${thread.resolved ? '  (resolved)' : ''}`);
    yield* Console.log(`${thread.author}: ${thread.body}`);
    yield* Effect.forEach(thread.replies, (entry) => Console.log(`${entry.author}: ${entry.body}`), { discard: true });
  });
