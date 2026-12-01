import { Context, DateTime, Effect, FileSystem, Layer, Option, Path, Random, Schema, Semaphore, Stream, SubscriptionRef } from 'effect';

import { Note, type NoteInput, NoteMissing, isComment } from './protocol.js';
import { Repo } from './repo.js';

export class NoteWithoutLine extends Schema.TaggedError<NoteWithoutLine>()('NoteWithoutLine', {
  filePath: Schema.String,
}) {
  override get message() {
    return `A note on ${this.filePath} needs a positive newLine or oldLine`;
  }
}

export class NotesUnwritable extends Schema.TaggedError<NotesUnwritable>()('NotesUnwritable', {
  directory: Schema.String,
}) {
  override get message() {
    return `cannot write notes in ${this.directory}`;
  }
}

const decodeNote = Schema.decodeUnknownOption(Schema.fromJsonString(Note));

const hex = (value: number) => value.toString(16).padStart(8, '0');

const ordered = (notes: readonly Note[]) =>
  notes.toSorted(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.line - b.line ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );

const latestMessageAt = (thread: Note) => thread.replies?.at(-1)?.createdAt ?? thread.createdAt;

const isOpenThread = (note: Note) => isComment(note) && note.resolved !== true;

const isSameLine = (a: Note, b: Note) => a.filePath === b.filePath && a.side === b.side && a.line === b.line;

const openThreadAt = (notes: readonly Note[], place: Note) =>
  notes
    .filter((note) => isOpenThread(note) && isSameLine(note, place))
    .toSorted((a, b) => latestMessageAt(b).localeCompare(latestMessageAt(a)))
    .at(0);

const bodyOf = ({ summary, rationale }: Note) =>
  rationale === undefined || rationale === summary ? summary : `${summary}\n\n${rationale}`;

const withMessage = (thread: Note, message: Note): Note => ({
  ...thread,
  ...(message.explainer === undefined ? {} : { explainer: message.explainer }),
  replies: [
    ...(thread.replies ?? []),
    { id: message.id, author: message.author, body: bodyOf(message), createdAt: message.createdAt },
  ],
});

export class Notes extends Context.Service<
  Notes,
  {
    readonly list: Effect.Effect<readonly Note[]>;
    readonly changes: Stream.Stream<readonly Note[]>;
    readonly add: (inputs: readonly NoteInput[]) => Effect.Effect<readonly Note[], NoteWithoutLine | NotesUnwritable>;
    readonly addToThread: (input: NoteInput) => Effect.Effect<Note, NoteWithoutLine | NotesUnwritable>;
    readonly remove: (id: string) => Effect.Effect<void, NotesUnwritable>;
    readonly clear: (filePath: string | undefined) => Effect.Effect<number, NotesUnwritable>;
    readonly reply: (id: string, author: string, body: string) => Effect.Effect<Note, NoteMissing | NotesUnwritable>;
    readonly resolve: (id: string, resolved: boolean) => Effect.Effect<Note, NoteMissing | NotesUnwritable>;
    readonly toComment: (id: string) => Effect.Effect<Note, NoteMissing | NotesUnwritable>;
  }
>()('sidediff/Notes') {
  static readonly layer = Layer.effect(
    Notes,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { notes: directory } = yield* Repo;

      const unwritable = () => new NotesUnwritable({ directory });
      const fileOf = (id: string) => path.join(directory, `${id}.json`);

      const newId = Effect.map(
        Effect.all([Random.nextIntBetween(0, 0xffffffff), Random.nextIntBetween(0, 0xffffffff)]),
        ([a, b]) => `${hex(a)}${hex(b)}`,
      );

      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const loaded = yield* Effect.forEach(
        names.filter((name) => name.endsWith('.json')),
        (name) =>
          fs.readFileString(path.join(directory, name)).pipe(
            Effect.map(decodeNote),
            Effect.orElseSucceed(() => Option.none<Note>()),
          ),
        { concurrency: 16 },
      );

      const state = yield* SubscriptionRef.make(
        ordered(loaded.flatMap((note) => (Option.isSome(note) ? [note.value] : []))),
      );

      const oneAtATime = (yield* Semaphore.make(1)).withPermits(1);

      const write = (note: Note) =>
        fs.makeDirectory(directory, { recursive: true }).pipe(
          Effect.andThen(fs.writeFileString(fileOf(note.id), JSON.stringify(note))),
          Effect.mapError(unwritable),
        );

      const erase = (id: string) => fs.remove(fileOf(id), { force: true }).pipe(Effect.mapError(unwritable));

      const put = (notes: readonly Note[]) =>
        SubscriptionRef.update(state, (current) =>
          ordered([...current.filter((note) => !notes.some((next) => next.id === note.id)), ...notes]),
        );

      const find = (id: string) =>
        Effect.flatMap(SubscriptionRef.get(state), (current) =>
          Option.match(Option.fromNullishOr(current.find((note) => note.id === id)), {
            onNone: () => Effect.fail(new NoteMissing({ id })),
            onSome: Effect.succeed,
          }),
        );

      const toNote = Effect.fnUntraced(function* (input: NoteInput) {
        const line = input.newLine ?? input.oldLine;
        if (line === undefined) return yield* new NoteWithoutLine({ filePath: input.filePath });

        const id = yield* newId;
        const now = yield* DateTime.now;

        return {
          id,
          filePath: input.filePath,
          side: input.newLine === undefined ? 'deletions' : 'additions',
          line,
          summary: input.summary,
          ...(input.rationale === undefined ? {} : { rationale: input.rationale }),
          author: input.author ?? 'agent',
          createdAt: DateTime.formatIso(now),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.explainer === undefined ? {} : { explainer: input.explainer }),
        } satisfies Note;
      });

      const add = Effect.fn('Notes.add')(function* (inputs: readonly NoteInput[]) {
        const created = yield* Effect.forEach(inputs, toNote);

        yield* Effect.forEach(created, write, { concurrency: 16, discard: true });
        yield* put(created);

        return created;
      }, oneAtATime);

      const addToThread = Effect.fn('Notes.addToThread')(function* (input: NoteInput) {
        const message = yield* toNote(input);
        const thread = openThreadAt(yield* SubscriptionRef.get(state), message);
        const next = thread === undefined ? message : withMessage(thread, message);

        yield* write(next);
        yield* put([next]);

        return next;
      }, oneAtATime);

      const remove = Effect.fn('Notes.remove')(function* (id: string) {
        yield* erase(id);
        yield* SubscriptionRef.update(state, (current) => current.filter((note) => note.id !== id));
      }, oneAtATime);

      const clear = Effect.fn('Notes.clear')(function* (filePath: string | undefined) {
        const doomed = (yield* SubscriptionRef.get(state)).filter(
          (note) => filePath === undefined || note.filePath === filePath,
        );

        yield* Effect.forEach(doomed, (note) => erase(note.id), { concurrency: 16, discard: true });
        yield* SubscriptionRef.update(state, (current) => current.filter((note) => !doomed.includes(note)));

        return doomed.length;
      }, oneAtATime);

      const change = Effect.fnUntraced(function* (id: string, edit: (note: Note) => Effect.Effect<Note>) {
        const note = yield* find(id);
        const next = yield* edit(note);

        yield* write(next);
        yield* put([next]);

        return next;
      }, oneAtATime);

      const reply = (id: string, author: string, body: string) =>
        change(id, (note) =>
          Effect.map(Effect.all([newId, DateTime.now]), ([replyId, now]) => ({
            ...note,
            kind: 'comment' as const,
            replies: [...(note.replies ?? []), { id: replyId, author, body, createdAt: DateTime.formatIso(now) }],
          })),
        );

      const resolve = (id: string, resolved: boolean) => change(id, (note) => Effect.succeed({ ...note, resolved }));

      const toComment = (id: string) => change(id, (note) => Effect.succeed({ ...note, kind: 'comment' as const }));

      return Notes.of({
        list: SubscriptionRef.get(state),
        changes: SubscriptionRef.changes(state),
        add,
        addToThread,
        remove,
        clear,
        reply,
        resolve,
        toComment,
      });
    }),
  );
}
