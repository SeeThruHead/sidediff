// @vitest-environment happy-dom
import { RegistryContext } from '@effect/atom-react';
import { AtomRegistry } from 'effect/reactivity';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { renderThread } from './FileSection';
import type { Note } from './patch';

const sent = vi.hoisted(() => ({ reply: vi.fn(), resolve: vi.fn() }));

vi.mock('./client', async (original) => {
  const { AsyncResult, Atom } = await import('effect/reactivity');

  return {
    ...(await original<typeof import('./client')>()),
    snapshotAtom: Atom.make(AsyncResult.initial()),
    replyToThread: sent.reply,
    resolveThread: sent.resolve,
  };
});

const thread = (id: string): Note => ({
  id,
  filePath: 'src/app.ts',
  side: 'additions',
  line: 48,
  summary: `thread ${id}`,
  author: 'agent',
  createdAt: '2026-12-01T00:00:00.000Z',
  kind: 'comment',
});

const first = thread('first');
const second = thread('second');

const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;

const openPage = () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const registry = AtomRegistry.make();

  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const boxOf = (id: string) =>
    [...host.querySelectorAll('.inline-thread')].find((box) => box.textContent?.includes(`thread ${id}`));
  const inputOf = (id: string) => boxOf(id)?.querySelector('textarea');

  return {
    show: (notes: readonly Note[]) =>
      act(async () =>
        root.render(
          createElement(
            RegistryContext.Provider,
            { value: registry },
            ...notes.map((note, index) => createElement('div', { key: index }, renderThread(note))),
          ),
        ),
      ),
    type: (id: string, text: string) =>
      act(async () => {
        const input = inputOf(id);
        setValue?.call(input, text);
        input?.dispatchEvent(new Event('input', { bubbles: true }));
      }),
    press: (id: string, label: string) =>
      act(async () =>
        [...(boxOf(id)?.querySelectorAll('button') ?? [])].find((button) => button.textContent === label)?.click(),
      ),
    drafts: () => [inputOf('first')?.value, inputOf('second')?.value],
  };
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
});

it('sends a reply to the thread it was typed in', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.type('second', 'for the second');
  await page.press('second', 'Reply');

  expect(sent.reply).toHaveBeenCalledExactlyOnceWith('second', 'for the second');
});

it('keeps a draft with its thread when the threads on the line change places', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.type('second', 'for the second');
  await page.show([second, first]);

  expect(page.drafts()).toEqual(['', 'for the second']);

  await page.press('second', 'Reply');
  expect(sent.reply).toHaveBeenCalledExactlyOnceWith('second', 'for the second');
});

it('never hands a draft to the thread that takes the place of a removed one', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.type('first', 'for the first');
  await page.show([second]);

  expect(page.drafts()).toEqual([undefined, '']);
});

it('keeps a draft while its thread is off the page', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.type('second', 'for the second');
  await page.show([]);
  await page.show([first, second]);

  expect(page.drafts()).toEqual(['', 'for the second']);
});

it('resolves the thread whose button was pressed after they change places', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.show([second, first]);
  await page.press('first', 'Resolve');

  expect(sent.resolve).toHaveBeenCalledExactlyOnceWith('first', true);
});

it('clears only the draft that was sent', async () => {
  const page = openPage();
  await page.show([first, second]);
  await page.type('first', 'for the first');
  await page.type('second', 'for the second');
  await page.press('second', 'Reply');

  expect(page.drafts()).toEqual(['for the first', '']);
});
