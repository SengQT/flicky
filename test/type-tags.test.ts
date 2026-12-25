import { expect, test } from 'bun:test';
import { parseTypeTags, stripTypeTags } from '../src/shared/type-tags';

test('reads and removes a tag whose text contains an escaped bracket', () => {
  const reply = 'Paste this. [TYPE:list\\[0\\] = 1] Done.';
  expect(parseTypeTags(reply)).toEqual(['list[0] = 1']);
  expect(stripTypeTags(reply)).toBe('Paste this.  Done.');
});

test('hides a tag that is still being streamed', () => {
  expect(stripTypeTags('Here you go. [TYPE:hello wor')).toBe('Here you go.');
});
