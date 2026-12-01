import { Atom } from 'effect/reactivity';

import type { Side } from '../src/protocol';

export const replyDraft = (noteId: string) => `reply:${noteId}`;

export const threadDraft = (path: string, side: Side, line: number) => `thread:${path}:${side}:${line}`;

export const draftAtom = Atom.family((_owner: string) => Atom.make('').pipe(Atom.keepAlive));
