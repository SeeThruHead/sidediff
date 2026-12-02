import { Context, Effect, FileSystem, Layer, Path, Schema, Semaphore, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { FeedHome } from './home.js';
import { type Pull, PullUnavailable, type PrRef, pullParts } from './protocol.js';

const GhPull = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(['OPEN', 'CLOSED', 'MERGED']),
  baseRefName: Schema.String,
  headRefOid: Schema.String,
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  author: Schema.Struct({ login: Schema.String }),
});

const decodeGhPull = Schema.decodeUnknownEffect(Schema.fromJsonString(GhPull));

const GH_FIELDS = 'title,url,state,baseRefName,headRefOid,reviewDecision,author';

const GH_CREDENTIALS = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

const QUIET_GIT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

export type PullView = {
  readonly title: string;
  readonly url: string;
  readonly author: string;
  readonly baseRef: string;
  readonly head: string;
  readonly state: 'open' | 'merged' | 'closed';
  readonly approved: boolean;
};

const toView = (pull: typeof GhPull.Type): PullView => ({
  title: pull.title,
  url: pull.url,
  author: pull.author.login,
  baseRef: pull.baseRefName,
  head: pull.headRefOid,
  state: pull.state === 'OPEN' ? 'open' : pull.state === 'MERGED' ? 'merged' : 'closed',
  approved: pull.reviewDecision === 'APPROVED',
});

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? '';

const verbOf = (args: readonly string[]) => args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? '';

export class Pulls extends Context.Service<
  Pulls,
  {
    readonly view: (ref: PrRef) => Effect.Effect<PullView, PullUnavailable>;
    readonly checkout: (ref: PrRef, repoDir: string | undefined) => Effect.Effect<Pull, PullUnavailable>;
    readonly fileDiff: (pull: Pull, file: string) => Effect.Effect<string, PullUnavailable>;
  }
>()('sidediff/feed/Pulls') {
  static readonly layer = Layer.effect(
    Pulls,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* FeedHome;

      const oneClone = (yield* Semaphore.make(1)).withPermits(1);

      const exec = (ref: PrRef, command: string, args: readonly string[], cwd?: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(command, [...args], { cwd, env: QUIET_GIT, extendEnv: true }),
            );
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(handle.stdout)),
                Stream.mkString(Stream.decodeText(handle.stderr)),
                handle.exitCode,
              ],
              { concurrency: 3 },
            );
            if (exitCode !== 0)
              return yield* new PullUnavailable({ ref, reason: `${command} ${verbOf(args)} failed: ${lastLine(stderr)}` });

            return stdout;
          }),
        ).pipe(
          Effect.catchTag('PlatformError', () =>
            Effect.fail(new PullUnavailable({ ref, reason: `${command} is not installed on the machine running sidediff` })),
          ),
        );

      const git = (ref: PrRef, cwd: string, args: readonly string[]) =>
        Effect.map(exec(ref, 'git', [...GH_CREDENTIALS, ...args], cwd), (out) => out.trim());

      const view = Effect.fn('Pulls.view')(function* (ref: PrRef) {
        const { slug, number } = pullParts(ref);
        const json = yield* exec(ref, 'gh', ['pr', 'view', String(number), '--repo', slug, '--json', GH_FIELDS]);
        const pull = yield* decodeGhPull(json).pipe(
          Effect.mapError(() => new PullUnavailable({ ref, reason: 'gh returned a pull request sidediff cannot read' })),
        );

        return toView(pull);
      });

      const cacheOf = (ref: PrRef) => {
        const { owner, repo } = pullParts(ref);
        return path.join(home.repos, owner, `${repo}.git`);
      };

      const cloned = (ref: PrRef, dir: string) =>
        Effect.gen(function* () {
          if (yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false))) return;

          const { slug } = pullParts(ref);
          yield* fs
            .makeDirectory(path.dirname(dir), { recursive: true })
            .pipe(Effect.mapError(() => new PullUnavailable({ ref, reason: `cannot create ${path.dirname(dir)}` })));
          yield* git(ref, path.dirname(dir), [
            'clone',
            '--bare',
            '--filter=blob:none',
            '--no-tags',
            `https://github.com/${slug}.git`,
            dir,
          ]);
          yield* git(ref, dir, ['config', '--add', 'credential.helper', '']);
          yield* git(ref, dir, ['config', '--add', 'credential.helper', '!gh auth git-credential']);
        }).pipe(oneClone);

      const checkout = Effect.fn('Pulls.checkout')(function* (ref: PrRef, repoDir: string | undefined) {
        const { slug, number } = pullParts(ref);
        const pull = yield* view(ref);
        const dir = repoDir ?? cacheOf(ref);
        if (repoDir === undefined) yield* cloned(ref, dir);

        const source = repoDir === undefined ? 'origin' : `https://github.com/${slug}.git`;
        const headRef = `refs/sidediff/pull/${number}`;
        const baseRef = `refs/sidediff/base/${number}`;
        yield* git(ref, dir, [
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          source,
          `+refs/pull/${number}/head:${headRef}`,
          `+refs/heads/${pull.baseRef}:${baseRef}`,
        ]);
        const head = yield* git(ref, dir, ['rev-parse', headRef]);
        const mergeBase = yield* git(ref, dir, ['merge-base', baseRef, headRef]);

        return {
          ref,
          title: pull.title,
          url: pull.url,
          author: pull.author,
          baseRef: pull.baseRef,
          head,
          mergeBase,
          repoDir: dir,
        };
      });

      const fileDiff = Effect.fn('Pulls.fileDiff')(function* (pull: Pull, file: string) {
        return yield* exec(
          pull.ref,
          'git',
          [
            '-c',
            'core.quotepath=false',
            ...GH_CREDENTIALS,
            'diff',
            '--no-color',
            '--no-ext-diff',
            '--find-renames',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            pull.mergeBase,
            pull.head,
            '--',
            file,
          ],
          pull.repoDir,
        );
      });

      return Pulls.of({ view, checkout, fileDiff });
    }),
  );
}
