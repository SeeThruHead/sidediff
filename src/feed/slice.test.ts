import { expect, it } from '@effect/vitest';
import { Option, Schema } from 'effect';

import { CONTEXT, type Row, readPatch, slicePatch } from './slice.js';

const between = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const Op = Schema.Literals(['+', '-', ' ']);

const HunkPlan = Schema.Struct({
  gap: between(1, 20),
  ops: Schema.Array(Op).check(Schema.isBetweenLength(0, 12)),
  change: Schema.Literals(['+', '-']),
});

const Plan = Schema.Array(HunkPlan).check(Schema.isBetweenLength(1, 5));

const Window = Schema.Struct({ start: between(1, 120), size: between(0, 12) });

type Built = { readonly old: number; readonly new: number; readonly lines: readonly string[]; readonly rows: readonly Row[] };

const header = (start: number, count: number) => `${count === 0 ? start - 1 : start},${count}`;

const buildHunk = (at: Built, plan: typeof HunkPlan.Type): Built => {
  const origin = { old: at.old + plan.gap, new: at.new + plan.gap };
  const ops = [...plan.ops, plan.change];
  const walked = ops.reduce(
    (state, op) => {
      const row = { text: `${op}line ${state.old}/${state.new}`, old: state.old, new: state.new, tail: [] };

      return {
        old: op === '+' ? state.old : state.old + 1,
        new: op === '-' ? state.new : state.new + 1,
        rows: [...state.rows, row],
      };
    },
    { ...origin, rows: [] as readonly Row[] },
  );
  const oldCount = ops.filter((op) => op !== '+').length;
  const newCount = ops.filter((op) => op !== '-').length;

  return {
    old: walked.old,
    new: walked.new,
    lines: [
      ...at.lines,
      `@@ -${header(origin.old, oldCount)} +${header(origin.new, newCount)} @@ fn()`,
      ...walked.rows.map((row) => row.text),
    ],
    rows: [...at.rows, ...walked.rows],
  };
};

const build = (plan: typeof Plan.Type) => {
  const built = plan.reduce(buildHunk, {
    old: 0,
    new: 0,
    lines: ['diff --git a/f.ts b/f.ts', '--- a/f.ts', '+++ b/f.ts'],
    rows: [],
  });

  return { patch: `${built.lines.join('\n')}\n`, rows: built.rows };
};

const rowsOf = (patch: string) => readPatch(patch).hunks.flatMap((hunk) => hunk.rows);

const keyOf = (row: Row) => `${row.old}/${row.new}/${row.text}`;

const isChange = (row: Row) => row.text.startsWith('+') || row.text.startsWith('-');

it.prop('reads back every row of a patch with its old and new line numbers', { plan: Plan }, ({ plan }) => {
  const built = build(plan);

  expect(rowsOf(built.patch).map(keyOf)).toEqual(built.rows.map(keyOf));
});

it.prop(
  'a slice keeps every change in the asked lines, only rows near them, and numbers them as the PR does',
  { plan: Plan, window: Window },
  ({ plan, window }) => {
    const built = build(plan);
    const lines = { start: window.start, end: window.start + window.size };
    const asked = (row: Row) => row.new >= lines.start && row.new <= lines.end;
    const sliced = slicePatch(built.patch, lines);
    const wanted = built.rows.filter((row) => isChange(row) && asked(row));

    expect(Option.isSome(sliced)).toBe(wanted.length > 0);
    if (Option.isNone(sliced)) return;

    const shown = rowsOf(sliced.value);
    const original = new Set(built.rows.map(keyOf));

    expect(shown.every((row) => original.has(keyOf(row)))).toBe(true);
    expect(shown.every((row) => row.new >= lines.start - CONTEXT && row.new <= lines.end + CONTEXT)).toBe(true);
    expect(wanted.every((row) => shown.some((kept) => keyOf(kept) === keyOf(row)))).toBe(true);
  },
);

it.prop('without lines a code card shows the whole file diff', { plan: Plan }, ({ plan }) => {
  const built = build(plan);

  expect(slicePatch(built.patch, undefined)).toEqual(Option.some(built.patch));
});

it('keeps the no-newline marker with the line it belongs to', () => {
  const patch = [
    'diff --git a/f.ts b/f.ts',
    '--- a/f.ts',
    '+++ b/f.ts',
    '@@ -1,2 +1,2 @@',
    ' first',
    '-second',
    '\\ No newline at end of file',
    '+second line',
    '\\ No newline at end of file',
    '',
  ].join('\n');

  expect(slicePatch(patch, { start: 2, end: 2 })).toEqual(Option.some(patch));
});

it('says a file the PR does not change has nothing to show', () => {
  expect(slicePatch('', { start: 1, end: 3 })).toEqual(Option.none());
});
