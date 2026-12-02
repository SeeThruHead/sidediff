import { NodeServices } from '@effect/platform-node';
import { expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path, Schema } from 'effect';

import { FeedHome } from './home.js';
import { type Pull, PrRef } from './protocol.js';
import { Feed } from './store.js';

const TemporaryHome = Layer.effect(
  FeedHome,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sidediff-feed-' });

    return FeedHome.of({
      root,
      prs: path.join(root, 'prs'),
      repos: path.join(root, 'repos'),
      serverFile: path.join(root, 'server.json'),
    });
  }),
);

const ref = Schema.decodeSync(PrRef)('acme/shop#42');

const pull: Pull = {
  ref,
  title: 'Retry payments',
  url: 'https://github.com/acme/shop/pull/42',
  author: 'sam',
  baseRef: 'main',
  head: 'b'.repeat(40),
  mergeBase: 'a'.repeat(40),
  repoDir: '/tmp/none',
};

const codeCard = { kind: 'code', title: 'The retry loop', body: '', file: 'src/pay.ts', patch: '', head: pull.head } as const;

const inFeed = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.provide(test, Feed.layer.pipe(Layer.provideMerge(TemporaryHome), Layer.provideMerge(NodeServices.layer)));

it.effect('a reply lands on the thread it names when two threads share a code line', () =>
  Effect.gen(function* () {
    const feed = yield* Feed;
    yield* feed.admit(pull);
    const card = yield* feed.addCard(ref, codeCard);
    const anchor = { side: 'additions', line: 12 } as const;
    const first = yield* feed.startThread({ ref, card: card.id, anchor, author: 'shane', body: 'why three tries?' });
    const second = yield* feed.startThread({ ref, card: card.id, anchor, author: 'shane', body: 'is this idempotent?' });

    yield* feed.reply(second.thread.id, 'agent', 'yes, the key is the order id');

    const [pr] = yield* feed.list;
    const byId = (id: string) => pr?.threads.find((thread) => thread.id === id);
    expect(byId(first.thread.id)?.replies).toEqual([]);
    expect(byId(second.thread.id)?.replies.map((entry) => entry.body)).toEqual(['yes, the key is the order id']);
  }).pipe(inFeed),
);

it.effect('reactions continue the open card thread instead of starting new ones', () =>
  Effect.gen(function* () {
    const feed = yield* Feed;
    yield* feed.admit(pull);
    const card = yield* feed.addCard(ref, { kind: 'decision', title: 'Retries live in the client', body: '' });

    const first = yield* feed.react(ref, card.id, 'weird', 'shane');
    const second = yield* feed.react(ref, card.id, 'right', 'shane');

    expect(second.thread.id).toBe(first.thread.id);
    expect([second.thread.body, ...second.thread.replies.map((entry) => entry.body)]).toEqual([
      'Looks weird',
      'Looks right',
    ]);
    expect(second.pr.cards[0]?.reaction).toBe('right');
  }).pipe(inFeed),
);

it.effect('the inbox survives a restart, and a PR marked done leaves it until it is added again', () =>
  Effect.gen(function* () {
    yield* Effect.provide(
      Effect.gen(function* () {
        const feed = yield* Feed;
        yield* feed.admit(pull);
        yield* feed.addCard(ref, { kind: 'note', title: 'Read the migration first', body: '' });
        yield* feed.leave(ref, 'done');
      }),
      Feed.layer,
    );

    const reloaded = yield* Effect.provide(
      Effect.gen(function* () {
        const feed = yield* Feed;
        const before = yield* feed.list;
        const readded = yield* feed.admit({ ...pull, title: 'Retry payments (v2)' });

        return { before, readded };
      }),
      Feed.layer,
    );

    expect(reloaded.before.map((pr) => pr.status.state)).toEqual(['left']);
    expect(reloaded.readded.status.state).toBe('open');
    expect(reloaded.readded.title).toBe('Retry payments (v2)');
    expect(reloaded.readded.cards.map((card) => card.title)).toEqual(['Read the migration first']);
  }).pipe(Effect.provide(TemporaryHome), Effect.provide(NodeServices.layer)),
);

it.effect('a thread on a card that was removed is gone with it', () =>
  Effect.gen(function* () {
    const feed = yield* Feed;
    yield* feed.admit(pull);
    const card = yield* feed.addCard(ref, codeCard);
    const started = yield* feed.startThread({ ref, card: card.id, anchor: undefined, author: 'shane', body: 'hm' });

    yield* feed.removeCard(ref, card.id);

    const error = yield* Effect.flip(feed.reply(started.thread.id, 'agent', 'answer'));
    expect(error._tag).toBe('ThreadMissing');
  }).pipe(inFeed),
);
