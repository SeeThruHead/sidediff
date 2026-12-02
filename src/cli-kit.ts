import { Effect } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

export const openBrowser = (url: string) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.exitCode(
      process.platform === 'darwin'
        ? ChildProcess.make('open', [url])
        : process.platform === 'win32'
          ? ChildProcess.make('cmd', ['/c', 'start', '', url])
          : ChildProcess.make('xdg-open', [url]),
    ),
  ).pipe(Effect.ignore);

export const defined = <A extends Record<string, unknown>>(fields: A) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof A]: Exclude<A[K], undefined>;
  };
