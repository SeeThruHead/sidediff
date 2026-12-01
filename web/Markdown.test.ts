import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { RichText } from './Markdown';

const CODE_BLOCK = /<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/g;

const render = (lines: readonly string[]) =>
  renderToStaticMarkup(createElement(RichText, { text: lines.join('\n') }));

const codeBlocks = (lines: readonly string[]) =>
  [...render(lines).matchAll(CODE_BLOCK)].map((match) => (match[1] ?? '').trimEnd().split('\n'));

describe('fenced code in a reply', () => {
  it.each([
    ['four backticks hold three', ['````', '```ts', 'a', '```', 'b', '````'], [['```ts', 'a', '```', 'b']]],
    ['five backticks hold four', ['`````', '````', 'a', '````', '`````'], [['````', 'a', '````']]],
    ['tildes hold backticks', ['~~~', '```ts', 'a', '```', '~~~'], [['```ts', 'a', '```']]],
    ['backticks hold tildes', ['```', '~~~', 'a', '~~~', '```'], [['~~~', 'a', '~~~']]],
    ['four tildes hold three', ['~~~~', '~~~', 'a', '~~~', '~~~~'], [['~~~', 'a', '~~~']]],
    ['a longer closer closes', ['```', 'a', '`````', 'after'], [['a']]],
    ['a shorter closer does not', ['````', 'a', '```', 'b', '````'], [['a', '```', 'b']]],
    ['an info string never closes', ['```', 'a', '```ts', 'b', '```'], [['a', '```ts', 'b']]],
    ['an unclosed fence runs to the end', ['````', 'a', '```'], [['a', '```']]],
  ])('%s', (_rule, reply, expected) => {
    expect(codeBlocks(reply)).toEqual(expected);
  });

  it('renders the text after a four-backtick block as text', () => {
    const html = render(['````', '```', 'a', '```', '````', 'after']);

    expect(html).toContain('<p>after</p>');
    expect(html.match(/<pre>/g)).toHaveLength(1);
  });

  it('closes a three-backtick block at the inner closer, leaving a stray block', () => {
    expect(codeBlocks(['```', '```ts', 'a', '```', 'b', '```'])).toEqual([['```ts', 'a'], ['']]);
  });

  it('hands a tagged four-backtick block to the highlighter as one snippet', () => {
    const html = render(['````md', '```ts', 'a', '```', '````', 'after']);

    expect(html.match(/rich-text-code/g)).toHaveLength(1);
    expect(html).not.toContain('<pre><code');
    expect(html).toContain('<p>after</p>');
  });
});
