import { Schema, SchemaTransformation } from 'effect';
import { Rpc, RpcGroup } from 'effect/rpc';

import { Reply, Side, Working } from '../protocol.js';

export const PrRef = Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+#[1-9]\d*$/)).pipe(Schema.brand('PrRef'));
export type PrRef = typeof PrRef.Type;

const PULL_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/;

const PullUrl = Schema.String.check(Schema.isPattern(PULL_URL)).pipe(
  Schema.decodeTo(
    PrRef,
    SchemaTransformation.transform({
      decode: (url) => url.replace(PULL_URL, '$1/$2#$3'),
      encode: (ref) => `https://github.com/${ref.replace('#', '/pull/')}`,
    }),
  ),
);

export const PrRefInput = Schema.Union([PrRef, PullUrl]);

export const pullParts = (ref: PrRef) => {
  const [slug = '', number = ''] = ref.split('#');
  const [owner = '', repo = ''] = slug.split('/');

  return { slug, owner, repo, number: Number(number) };
};

const Line = Schema.Int.check(Schema.isGreaterThan(0));

export const CardId = Schema.String.check(Schema.isPattern(/^c-[0-9a-f]+$/)).pipe(Schema.brand('CardId'));
export type CardId = typeof CardId.Type;

export const ThreadId = Schema.String.check(Schema.isPattern(/^t-[0-9a-f]+$/)).pipe(Schema.brand('ThreadId'));
export type ThreadId = typeof ThreadId.Type;

export const isFeedThreadId = Schema.is(ThreadId);

export const LineRange = Schema.Struct({ start: Line, end: Line }).check(
  Schema.makeFilter((range) => range.start <= range.end || 'the first line must not come after the last'),
);
export type LineRange = typeof LineRange.Type;

export const Reaction = Schema.Literals(['right', 'weird']);
export type Reaction = typeof Reaction.Type;

export const reactionText: Readonly<Record<Reaction, string>> = { right: 'Looks right', weird: 'Looks weird' };

const cardFields = {
  id: CardId,
  title: Schema.NonEmptyString,
  body: Schema.String,
  createdAt: Schema.String,
  reaction: Schema.optionalKey(Reaction),
};

export const DecisionCard = Schema.Struct({ kind: Schema.Literal('decision'), ...cardFields });

export const FindingCard = Schema.Struct({
  kind: Schema.Literal('finding'),
  ...cardFields,
  link: Schema.optionalKey(Schema.String),
});

export const NoteCard = Schema.Struct({ kind: Schema.Literal('note'), ...cardFields });

export const CodeCard = Schema.Struct({
  kind: Schema.Literal('code'),
  ...cardFields,
  file: Schema.NonEmptyString,
  lines: Schema.optionalKey(LineRange),
  patch: Schema.String,
  head: Schema.String,
});
export type CodeCard = typeof CodeCard.Type;

export const Card = Schema.Union([DecisionCard, FindingCard, NoteCard, CodeCard]);
export type Card = typeof Card.Type;

export const CardKind = Schema.Literals(['decision', 'finding', 'code', 'note']);
export type CardKind = typeof CardKind.Type;

const draftFields = { title: Schema.NonEmptyString, body: Schema.optionalKey(Schema.String) };

export const CardInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('decision'), ...draftFields }),
  Schema.Struct({ kind: Schema.Literal('note'), ...draftFields }),
  Schema.Struct({ kind: Schema.Literal('finding'), ...draftFields, link: Schema.optionalKey(Schema.NonEmptyString) }),
  Schema.Struct({
    kind: Schema.Literal('code'),
    ...draftFields,
    file: Schema.NonEmptyString,
    lines: Schema.optionalKey(LineRange),
  }),
]);
export type CardInput = typeof CardInput.Type;

export const Anchor = Schema.Struct({ side: Side, line: Line });
export type Anchor = typeof Anchor.Type;

export const FeedThread = Schema.Struct({
  id: ThreadId,
  card: CardId,
  anchor: Schema.optionalKey(Anchor),
  author: Schema.String,
  body: Schema.NonEmptyString,
  createdAt: Schema.String,
  replies: Schema.Array(Reply),
  resolved: Schema.Boolean,
});
export type FeedThread = typeof FeedThread.Type;

export const LeftReason = Schema.Literals(['done', 'approved', 'merged', 'closed']);
export type LeftReason = typeof LeftReason.Type;

export const PrStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal('open') }),
  Schema.Struct({ state: Schema.Literal('left'), reason: LeftReason, at: Schema.String }),
]);
export type PrStatus = typeof PrStatus.Type;

export const Pull = Schema.Struct({
  ref: PrRef,
  title: Schema.String,
  url: Schema.String,
  author: Schema.String,
  baseRef: Schema.String,
  head: Schema.String,
  mergeBase: Schema.String,
  repoDir: Schema.String,
});
export type Pull = typeof Pull.Type;

export const FeedPr = Schema.Struct({
  ...Pull.fields,
  addedAt: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  status: PrStatus,
  cards: Schema.Array(Card),
  threads: Schema.Array(FeedThread),
});
export type FeedPr = typeof FeedPr.Type;

export const isOpen = (pr: FeedPr) => pr.status.state === 'open';

export const FeedEventKind = Schema.Literals(['thread', 'reply', 'resolved', 'reopened', 'reaction']);
export type FeedEventKind = typeof FeedEventKind.Type;

export const FeedEvent = Schema.Struct({
  seq: Schema.Int,
  kind: FeedEventKind,
  threadId: ThreadId,
  pr: PrRef,
  card: CardId,
  file: Schema.optionalKey(Schema.String),
  side: Schema.optionalKey(Side),
  line: Schema.optionalKey(Line),
  author: Schema.String,
  body: Schema.String,
  at: Schema.String,
});
export type FeedEvent = typeof FeedEvent.Type;

export const FeedSnapshot = Schema.Struct({
  prs: Schema.Array(FeedPr),
  working: Schema.Array(Working),
  reviewer: Schema.String,
});
export type FeedSnapshot = typeof FeedSnapshot.Type;

export class PullUnavailable extends Schema.TaggedError<PullUnavailable>()('PullUnavailable', {
  ref: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.ref}: ${this.reason}`;
  }
}

export class PrNotInFeed extends Schema.TaggedError<PrNotInFeed>()('PrNotInFeed', { ref: Schema.String }) {
  override get message() {
    return `${this.ref} is not in the feed; add it with \`sidediff feed add ${this.ref}\``;
  }
}

export class CardMissing extends Schema.TaggedError<CardMissing>()('CardMissing', {
  ref: Schema.String,
  card: Schema.String,
}) {
  override get message() {
    return `${this.ref} has no card ${this.card}`;
  }
}

export class ThreadMissing extends Schema.TaggedError<ThreadMissing>()('ThreadMissing', { id: Schema.String }) {
  override get message() {
    return `no feed thread ${this.id}`;
  }
}

export class LinesOutsideDiff extends Schema.TaggedError<LinesOutsideDiff>()('LinesOutsideDiff', {
  ref: Schema.String,
  file: Schema.String,
  lines: Schema.String,
}) {
  override get message() {
    return this.lines === ''
      ? `${this.file} is not changed in ${this.ref}`
      : `${this.file} has no changed lines in ${this.lines} in ${this.ref}; a code card shows part of the PR's diff`;
  }
}

export class FeedUnsaved extends Schema.TaggedError<FeedUnsaved>()('FeedUnsaved', { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const ref = PrRef;

export const FeedRpcs = RpcGroup.make(
  Rpc.make('Snapshots', { success: FeedSnapshot, stream: true }),
  Rpc.make('ListPrs', { success: Schema.Array(FeedPr) }),
  Rpc.make('AddPr', {
    payload: { ref, repoDir: Schema.optionalKey(Schema.NonEmptyString) },
    success: FeedPr,
    error: Schema.Union([PullUnavailable, FeedUnsaved]),
  }),
  Rpc.make('SetSummary', {
    payload: { ref, summary: Schema.String },
    success: FeedPr,
    error: Schema.Union([PrNotInFeed, FeedUnsaved]),
  }),
  Rpc.make('AddCard', {
    payload: { ref, card: CardInput },
    success: Card,
    error: Schema.Union([PrNotInFeed, PullUnavailable, LinesOutsideDiff, FeedUnsaved]),
  }),
  Rpc.make('RemoveCard', {
    payload: { ref, card: CardId },
    error: Schema.Union([PrNotInFeed, CardMissing, FeedUnsaved]),
  }),
  Rpc.make('Done', { payload: { ref }, success: FeedPr, error: Schema.Union([PrNotInFeed, FeedUnsaved]) }),
  Rpc.make('StartThread', {
    payload: { ref, card: CardId, anchor: Schema.optionalKey(Anchor), body: Schema.NonEmptyString },
    success: FeedThread,
    error: Schema.Union([PrNotInFeed, CardMissing, FeedUnsaved]),
  }),
  Rpc.make('Reply', {
    payload: {
      threadId: ThreadId,
      body: Schema.NonEmptyString,
      author: Schema.optionalKey(Schema.String),
    },
    success: FeedThread,
    error: Schema.Union([ThreadMissing, FeedUnsaved]),
  }),
  Rpc.make('Resolve', {
    payload: { threadId: ThreadId, resolved: Schema.Boolean, author: Schema.optionalKey(Schema.String) },
    success: FeedThread,
    error: Schema.Union([ThreadMissing, FeedUnsaved]),
  }),
  Rpc.make('React', {
    payload: { ref, card: CardId, reaction: Reaction },
    success: FeedThread,
    error: Schema.Union([PrNotInFeed, CardMissing, FeedUnsaved]),
  }),
  Rpc.make('Threads', {
    payload: { after: Schema.optionalKey(Schema.Int) },
    success: Schema.Array(FeedEvent),
    stream: true,
  }),
  Rpc.make('SetWorking', {
    payload: { threadId: ThreadId, status: Schema.optionalKey(Schema.String), done: Schema.Boolean },
  }),
);
