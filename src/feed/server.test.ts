import { NodeServices } from '@effect/platform-node';
import { expect, it } from '@effect/vitest';
import { Duration, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import { Git } from '../git.js';
import { FeedHome } from './home.js';
import { PrRef } from './protocol.js';
import { Pulls, type PullView } from './pulls.js';
import { FeedDesk, FeedOptions } from './server.js';
import { Feed } from './store.js';

const TemporaryHome = Layer.effect(
  FeedHome,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sidediff-feed-desk-' });

    return FeedHome.of({
      root,
      prs: path.join(root, 'prs'),
      repos: path.join(root, 'repos'),
      serverFile: path.join(root, 'server.json'),
    });
  }),
);

const refOf = Schema.decodeSync(PrRef);

const onGitHub: Readonly<Record<string, Pick<PullView, 'state' | 'approved'>>> = {
  'acme/shop#1': { state: 'merged', approved: true },
  'acme/shop#2': { state: 'open', approved: true },
  'acme/shop#3': { state: 'closed', approved: false },
  'acme/shop#4': { state: 'open', approved: false },
};

const GitHub = Layer.mock(Pulls, {
  view: (ref) =>
    Effect.succeed({
      title: ref,
      url: '',
      author: 'sam',
      baseRef: 'main',
      head: 'b',
      ...(onGitHub[ref] ?? { state: 'open', approved: false }),
    }),
});

const POLL = Duration.minutes(5);

const Desk = FeedDesk.layer.pipe(
  Layer.provideMerge(Feed.layer),
  Layer.provide(GitHub),
  Layer.provide(Layer.succeed(FeedOptions, { port: 0, host: '127.0.0.1', pollEvery: POLL })),
  Layer.provide(Git.layer),
  Layer.provideMerge(TemporaryHome),
  Layer.provideMerge(NodeServices.layer),
);

it.effect('PRs leave the inbox when they are merged, approved or closed, and the rest stay', () =>
  Effect.gen(function* () {
    const feed = yield* Feed;
    yield* Effect.forEach(Object.keys(onGitHub), (ref) =>
      feed.admit({ ref: refOf(ref), title: ref, url: '', author: 'sam', baseRef: 'main', head: 'b', mergeBase: 'a', repoDir: '' }),
    );
    yield* FeedDesk;

    yield* TestClock.adjust(POLL);
    const settled = yield* feed.changes.pipe(
      Stream.filter((prs) => prs.filter((pr) => pr.status.state === 'left').length >= 3),
      Stream.runHead,
    );

    const states = Object.fromEntries(Option.getOrElse(settled, () => []).map((pr) => [pr.ref, pr.status]));
    expect(states).toEqual({
      'acme/shop#1': expect.objectContaining({ state: 'left', reason: 'merged' }),
      'acme/shop#2': expect.objectContaining({ state: 'left', reason: 'approved' }),
      'acme/shop#3': expect.objectContaining({ state: 'left', reason: 'closed' }),
      'acme/shop#4': { state: 'open' },
    });
  }).pipe(Effect.provide(Desk)),
);
