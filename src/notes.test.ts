import { NodeServices } from '@effect/platform-node';
import { expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path } from 'effect';
import { TestClock } from 'effect/testing';

import { Notes } from './notes.js';
import type { NoteInput } from './protocol.js';
import { Repo } from './repo.js';

const TemporaryRepo = Layer.effect(
  Repo,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'sidediff-notes-' });

    return {
      root,
      inRepo: true,
      notes: path.join(root, 'notes'),
      state: root,
      serverFile: path.join(root, 'server.json'),
      explainerFile: path.join(root, 'explainer.json'),
      assets: path.join(root, 'attachments'),
    };
  }),
);

const TestNotes = Notes.layer.pipe(Layer.provideMerge(TemporaryRepo), Layer.provideMerge(NodeServices.layer));

const stop = (summary: string, overrides: Partial<NoteInput> = {}): NoteInput => ({
  filePath: 'src/app.ts',
  newLine: 48,
  summary,
  author: 'agent',
  kind: 'comment',
  ...overrides,
});

const bodies = (replies: readonly { readonly body: string }[] | undefined) => (replies ?? []).map((reply) => reply.body);

const inTemporaryRepo = <A, E, R>(test: Effect.Effect<A, E, R>) => Effect.provide(test, TestNotes);

it.effect('guiding to the same line twice continues one thread, keeping the reviewer replies', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const first = yield* notes.addToThread(stop('the retry never ends'));
    yield* notes.reply(first.id, 'reviewer', 'why not?');

    const second = yield* notes.addToThread(stop('the backoff is missing', { rationale: 'see the loop' }));

    expect(second.id).toBe(first.id);
    expect(second.summary).toBe('the retry never ends');
    expect(bodies(second.replies)).toEqual(['why not?', 'the backoff is missing\n\nsee the loop']);
    expect(second.replies?.at(-1)?.author).toBe('agent');
    expect(yield* notes.list).toHaveLength(1);
  }).pipe(inTemporaryRepo),
);

it.effect('continues a thread the reviewer started', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const [started] = yield* notes.add([stop('is this safe?', { author: 'reviewer' })]);
    const guided = yield* notes.addToThread(stop('it is not'));

    expect(guided.id).toBe(started?.id);
    expect(guided.author).toBe('reviewer');
    expect(bodies(guided.replies)).toEqual(['it is not']);
  }).pipe(inTemporaryRepo),
);

it.effect.each([
  ['another line', { newLine: 49 }],
  ['another file', { filePath: 'src/other.ts' }],
  ['the old side of the same line', { newLine: undefined, oldLine: 48 }],
] as const)('opens a new thread on %s', ([_where, elsewhere]) =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const { newLine, ...rest } = { ...stop('first'), ...elsewhere };
    yield* notes.addToThread(stop('first'));
    yield* notes.addToThread({ ...rest, ...(newLine === undefined ? {} : { newLine }) });

    expect(yield* notes.list).toHaveLength(2);
  }).pipe(inTemporaryRepo),
);

it.effect('opens a new thread when the one on the line is resolved', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const first = yield* notes.addToThread(stop('first'));
    yield* notes.resolve(first.id, true);
    const second = yield* notes.addToThread(stop('second'));

    expect(second.id).not.toBe(first.id);
    expect(yield* notes.list).toHaveLength(2);
  }).pipe(inTemporaryRepo),
);

it.effect('leaves an annotation on the line alone', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const [annotation] = yield* notes.add([stop('renamed', { kind: 'annotation' })]);
    const guided = yield* notes.addToThread(stop('first'));

    expect(guided.id).not.toBe(annotation?.id);
  }).pipe(inTemporaryRepo),
);

it.effect('continues the thread with the latest message when a line already has several', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const [first] = yield* notes.add([stop('first'), stop('second')]);
    yield* TestClock.adjust('1 second');
    yield* notes.reply(first?.id ?? '', 'reviewer', 'answer here');
    const guided = yield* notes.addToThread(stop('third'));

    expect(guided.id).toBe(first?.id);
  }).pipe(inTemporaryRepo),
);

it.effect('keeps two threads on one line apart and in order when one gets a reply', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const [first] = yield* notes.add([stop('first')]);
    yield* TestClock.adjust('1 second');
    const [second] = yield* notes.add([stop('second')]);
    yield* notes.reply(first?.id ?? '', 'reviewer', 'for the first');
    const afterFirst = yield* notes.list;
    yield* notes.reply(second?.id ?? '', 'reviewer', 'for the second');
    const afterSecond = yield* notes.list;

    expect(afterFirst.map((note) => note.summary)).toEqual(['first', 'second']);
    expect(afterSecond.map((note) => [note.summary, ...bodies(note.replies)])).toEqual([
      ['first', 'for the first'],
      ['second', 'for the second'],
    ]);
  }).pipe(inTemporaryRepo),
);

it.effect('points the thread at the newest explainer section, and keeps the old one when none is given', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    yield* notes.addToThread(stop('first', { explainer: 'intro' }));
    const moved = yield* notes.addToThread(stop('second', { explainer: 'retries' }));
    const kept = yield* notes.addToThread(stop('third'));

    expect([moved.explainer, kept.explainer]).toEqual(['retries', 'retries']);
  }).pipe(inTemporaryRepo),
);

it.effect('loses nothing when guides and replies arrive at once', () =>
  Effect.gen(function* () {
    const notes = yield* Notes;
    const first = yield* notes.addToThread(stop('first'));
    yield* Effect.all(
      [
        notes.addToThread(stop('second')),
        notes.reply(first.id, 'reviewer', 'reply'),
        notes.addToThread(stop('third')),
        notes.reply(first.id, 'reviewer', 'another'),
      ],
      { concurrency: 'unbounded' },
    );
    const [only, ...others] = yield* notes.list;

    expect(others).toEqual([]);
    expect(bodies(only?.replies).toSorted()).toEqual(['another', 'reply', 'second', 'third']);
  }).pipe(inTemporaryRepo),
);
