import { Effect, Option } from 'effect';

import { FeedHome } from './home.js';
import { type CardInput, LinesOutsideDiff, PrNotInFeed, type PrRef, pullParts } from './protocol.js';
import { Pulls } from './pulls.js';
import { slicePatch } from './slice.js';
import { Feed } from './store.js';

const knownClone = Effect.fnUntraced(function* (ref: PrRef) {
  const feed = yield* Feed;
  const home = yield* FeedHome;
  const { slug } = pullParts(ref);

  return (yield* feed.list).find(
    (pr) => pullParts(pr.ref).slug === slug && !pr.repoDir.startsWith(home.repos),
  )?.repoDir;
});

export const addPr = Effect.fn('feed.addPr')(function* (ref: PrRef, repoDir: string | undefined) {
  const feed = yield* Feed;
  const pulls = yield* Pulls;
  const pull = yield* pulls.checkout(ref, repoDir ?? (yield* knownClone(ref)));

  return yield* feed.admit(pull);
});

const linesLabel = (lines: { readonly start: number; readonly end: number } | undefined) =>
  lines === undefined ? '' : `${lines.start}-${lines.end}`;

export const addCard = Effect.fn('feed.addCard')(function* (ref: PrRef, input: CardInput) {
  const feed = yield* Feed;
  const pulls = yield* Pulls;
  const pr = (yield* feed.list).find((found) => found.ref === ref);
  if (pr === undefined) return yield* new PrNotInFeed({ ref });

  const body = input.body ?? '';
  if (input.kind === 'decision') return yield* feed.addCard(ref, { kind: 'decision', title: input.title, body });
  if (input.kind === 'note') return yield* feed.addCard(ref, { kind: 'note', title: input.title, body });
  if (input.kind === 'finding')
    return yield* feed.addCard(ref, {
      kind: 'finding',
      title: input.title,
      body,
      ...(input.link === undefined ? {} : { link: input.link }),
    });

  const patch = yield* pulls.fileDiff(pr, input.file);
  const sliced = slicePatch(patch, input.lines);
  if (Option.isNone(sliced))
    return yield* new LinesOutsideDiff({ ref, file: input.file, lines: linesLabel(input.lines) });

  return yield* feed.addCard(ref, {
    kind: 'code',
    title: input.title,
    body,
    file: input.file,
    ...(input.lines === undefined ? {} : { lines: input.lines }),
    patch: sliced.value,
    head: pr.head,
  });
});
