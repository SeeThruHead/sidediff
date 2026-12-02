import { Config, Context, Effect, Layer, Path } from 'effect';

export class FeedHome extends Context.Service<
  FeedHome,
  {
    readonly root: string;
    readonly prs: string;
    readonly repos: string;
    readonly serverFile: string;
  }
>()('sidediff/feed/FeedHome') {
  static readonly layer = Layer.effect(
    FeedHome,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* Effect.orDie(Config.String('HOME'));
      const stateHome = yield* Effect.orDie(
        Config.NonEmptyString('XDG_STATE_HOME').pipe(Config.withDefault(path.join(home, '.local', 'state'))),
      );
      const root = path.join(stateHome, 'sidediff', 'feed');

      return FeedHome.of({
        root,
        prs: path.join(root, 'prs'),
        repos: path.join(root, 'repos'),
        serverFile: path.join(root, 'server.json'),
      });
    }),
  );
}
