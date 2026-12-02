import { Duration, Effect, Option, Schema, Stream } from 'effect';
import type { RpcClientError } from 'effect/rpc';

export class ServerGone extends Schema.TaggedError<ServerGone>()('ServerGone', { reason: Schema.String }) {
  override get message() {
    return `lost the sidediff server (${this.reason}); it stopped or crashed. Start it again (\`sidediff <range>\` for a review, \`sidediff feed\` for the feed) and rerun this command`;
  }
}

export const awaitFirst = <A, R>(stream: Stream.Stream<A, RpcClientError.RpcClientError, R>, wait: number) =>
  stream.pipe(
    Stream.take(1),
    Stream.runHead,
    Effect.mapError((error) => new ServerGone({ reason: error.message })),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new ServerGone({ reason: 'it closed the connection' })),
        onSome: Effect.succeed,
      }),
    ),
    Effect.timeoutOption(Duration.seconds(wait)),
  );
