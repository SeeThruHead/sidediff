import { BrowserSocket } from '@effect/platform-browser';
import { Duration, Effect, Layer, Schedule, Stream } from 'effect';
import { Atom, AtomRegistry, AtomRpc } from 'effect/reactivity';
import { RpcClient, RpcSerialization } from 'effect/rpc';

import {
  type Anchor,
  type CardId,
  FeedRpcs,
  type FeedSnapshot,
  type PrRef,
  type Reaction,
  type ThreadId,
} from '../../src/feed/protocol';

const socketUrl = `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/rpc`;

export const registry = AtomRegistry.make();

export const connectedAtom = Atom.make(false).pipe(Atom.keepAlive);

const ConnectionStatus = Layer.succeed(RpcClient.ConnectionHooks, {
  onConnect: Effect.sync(() => registry.set(connectedAtom, true)),
  onDisconnect: Effect.sync(() => registry.set(connectedAtom, false)),
});

export class FeedRpcClient extends AtomRpc.Service<FeedRpcClient>()('FeedRpcClient', {
  group: FeedRpcs,
  protocol: RpcClient.layerProtocolSocket({ retryTransientErrors: true }).pipe(
    Layer.provide([BrowserSocket.layerWebSocket(socketUrl), RpcSerialization.layerNdjson, ConnectionStatus]),
  ),
}) {}

type Live = { readonly kind: 'value'; readonly value: FeedSnapshot } | { readonly kind: 'lost' };

export const feedAtom = FeedRpcClient.runtime
  .atom(
    Stream.unwrap(FeedRpcClient.use((client) => Effect.succeed(client('Snapshots', undefined)))).pipe(
      Stream.map((value): Live => ({ kind: 'value', value })),
      Stream.catchCause(() => Stream.succeed<Live>({ kind: 'lost' })),
      Stream.repeat(Schedule.spaced(Duration.seconds(1))),
      Stream.scan(
        (): FeedSnapshot | null => null,
        (latest, event) => (event.kind === 'value' ? event.value : latest),
      ),
    ),
  )
  .pipe(Atom.keepAlive);

const startThreadAtom = Atom.keepAlive(FeedRpcClient.mutation('StartThread'));
const replyAtom = Atom.keepAlive(FeedRpcClient.mutation('Reply'));
const resolveAtom = Atom.keepAlive(FeedRpcClient.mutation('Resolve'));
const reactAtom = Atom.keepAlive(FeedRpcClient.mutation('React'));
const doneAtom = Atom.keepAlive(FeedRpcClient.mutation('Done'));

export const startFeedThread = (ref: PrRef, card: CardId, anchor: Anchor | undefined, body: string) =>
  registry.set(startThreadAtom, { payload: { ref, card, body, ...(anchor === undefined ? {} : { anchor }) } });

export const replyToFeedThread = (threadId: ThreadId, body: string) =>
  registry.set(replyAtom, { payload: { threadId, body } });

export const resolveFeedThread = (threadId: ThreadId, resolved: boolean) =>
  registry.set(resolveAtom, { payload: { threadId, resolved } });

export const react = (ref: PrRef, card: CardId, reaction: Reaction) =>
  registry.set(reactAtom, { payload: { ref, card, reaction } });

export const markDone = (ref: PrRef) => registry.set(doneAtom, { payload: { ref } });
