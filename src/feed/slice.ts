import { Option } from 'effect';

export type Row = {
  readonly text: string;
  readonly old: number;
  readonly new: number;
  readonly tail: readonly string[];
};

export type Hunk = { readonly context: string; readonly rows: readonly Row[] };

export type FilePatch = { readonly header: readonly string[]; readonly hunks: readonly Hunk[] };

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

type Walk = { readonly old: number; readonly new: number; readonly rows: readonly Row[] };

const isChange = (row: Row) => row.text.startsWith('+') || row.text.startsWith('-');

const step = (at: Walk, text: string): Walk => {
  const previous = at.rows.at(-1);
  if (text.startsWith('\\') && previous !== undefined)
    return { ...at, rows: [...at.rows.slice(0, -1), { ...previous, tail: [...previous.tail, text] }] };

  const row = { text, old: at.old, new: at.new, tail: [] };
  if (text.startsWith('+')) return { ...at, new: at.new + 1, rows: [...at.rows, row] };
  if (text.startsWith('-')) return { ...at, old: at.old + 1, rows: [...at.rows, row] };

  return { old: at.old + 1, new: at.new + 1, rows: [...at.rows, row] };
};

const firstLineOf = (start: string | undefined, count: string | undefined) =>
  count === '0' ? Number(start ?? 0) + 1 : Number(start ?? 1);

const readHunk = (lines: readonly string[]): Hunk => {
  const [first = '', ...body] = lines;
  const match = HUNK_HEADER.exec(first);
  const walked = body.reduce(step, {
    old: firstLineOf(match?.[1], match?.[2]),
    new: firstLineOf(match?.[3], match?.[4]),
    rows: [],
  });

  return { context: match?.[5] ?? '', rows: walked.rows };
};

export const readPatch = (patch: string): FilePatch => {
  const lines = patch.replace(/\n$/, '').split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
  if (firstHunk === -1) return { header: lines, hunks: [] };

  const starts = lines.flatMap((line, index) => (line.startsWith('@@') ? [index] : []));

  return {
    header: lines.slice(0, firstHunk),
    hunks: starts.map((start, index) => readHunk(lines.slice(start, starts[index + 1]))),
  };
};

const counts = (rows: readonly Row[]) => ({
  old: rows.filter((row) => !row.text.startsWith('+')).length,
  new: rows.filter((row) => !row.text.startsWith('-')).length,
});

const startOf = (line: number, count: number) => (count === 0 ? line - 1 : line);

const writeHunk = (hunk: Hunk) => {
  const [first] = hunk.rows;
  if (first === undefined) return [];

  const sizes = counts(hunk.rows);
  const header = `@@ -${startOf(first.old, sizes.old)},${sizes.old} +${startOf(first.new, sizes.new)},${sizes.new} @@${hunk.context}`;

  return [header, ...hunk.rows.flatMap((row) => [row.text, ...row.tail])];
};

export const writePatch = (patch: FilePatch) => `${[...patch.header, ...patch.hunks.flatMap(writeHunk)].join('\n')}\n`;

export type Window = { readonly start: number; readonly end: number };

const within = (window: Window) => (row: Row) => row.new >= window.start && row.new <= window.end;

const trim = (hunk: Hunk, window: Window): Hunk => ({ ...hunk, rows: hunk.rows.filter(within(window)) });

export const CONTEXT = 3;

export const slicePatch = (patch: string, lines: Window | undefined): Option.Option<string> => {
  const read = readPatch(patch);
  const changed = read.hunks.flatMap((hunk) => hunk.rows).filter(isChange);
  const asked = lines ?? { start: 0, end: Number.MAX_SAFE_INTEGER };
  if (!changed.some(within(asked))) return Option.none();
  if (lines === undefined) return Option.some(patch);

  const shown = { start: lines.start - CONTEXT, end: lines.end + CONTEXT };
  const hunks = read.hunks.map((hunk) => trim(hunk, shown)).filter((hunk) => hunk.rows.some(isChange));

  return Option.some(writePatch({ header: read.header, hunks }));
};
