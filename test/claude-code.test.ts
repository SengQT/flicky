import { expect, test } from 'bun:test';
import { buildUserMessage, parseEvent, textDelta } from '../src/main/services/claude-code';

const shot = {
  dataBase64: 'abc',
  displayId: 1,
  imageWidth: 1600,
  imageHeight: 900,
  displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
  isCursorScreen: true,
};

test('sends the screenshot, full history and question as one line', () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    content: `turn-${i}.`,
  }));
  const line = buildUserMessage('what now?', [shot], history);
  expect(line.trimEnd().includes('\n')).toBe(false);
  const [label, image, question] = JSON.parse(line).message.content;
  expect(label.text).toContain('1600x900');
  expect(image.source.data).toBe('abc');
  expect(question.text).toContain('turn-19.');
  expect(question.text).toContain('turn-0.');
  expect(question.text.endsWith('what now?')).toBe(true);
});

test('reads streamed text and ignores everything else', () => {
  const delta = '{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"hi"}}}';
  expect(textDelta(parseEvent(delta)!)).toBe('hi');
  expect(textDelta({ type: 'result', result: 'hi' })).toBe('');
  expect(parseEvent('not json')).toBeNull();
});
