import { afterEach, expect, test } from 'bun:test';
import { OllamaAPI, recentHistory } from '../src/main/services/ollama-api';
import { usesFlickyModel } from '../src/main/services/local-model';
import type { LocalConnection } from '../src/shared/types';

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

async function ask(delta: Record<string, string>, model = 'my-ai') {
  let body: Record<string, unknown> = {};
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      body = (await req.json()) as Record<string, unknown>;
      return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    },
  });
  const seen: { answer?: string; error?: string } = {};
  await new OllamaAPI().streamChat(
    'hi', [{ dataBase64: 'abc', isCursorScreen: true }], [], model, { replyTone: 'friendly', connectionType: 'local' },
    {
      onChunk: () => {},
      onComplete: (text) => { seen.answer = text; },
      onError: (err) => { seen.error = err.message; },
    },
    `http://localhost:${server.port}`,
  );
  return { body, seen };
}

test('asks a local model to answer without hidden reasoning', async () => {
  const { body, seen } = await ask({ content: 'hello' });
  expect(body.reasoning_effort).toBe('none');
  expect(seen).toEqual({ answer: 'hello' });
});

test('reports an error when the model only reasons and never answers', async () => {
  const { seen } = await ask({ reasoning: 'hmm' });
  expect(seen.answer).toBeUndefined();
  expect(seen.error).toContain('without answering');
});

test('sends the screenshot to Qwen3.5', async () => {
  const { body } = await ask({ content: 'hello' }, 'qwen3.5-4b');
  expect(JSON.stringify(body.messages)).toContain('data:image/jpeg;base64,abc');
});

test('keeps the newest whole exchanges that fit a small model', () => {
  const history = ['a', 'b', 'c'].flatMap((c) => [
    { role: 'user' as const, content: c.repeat(10) },
    { role: 'assistant' as const, content: c.repeat(10) },
  ]);
  expect(recentHistory(history, 45).map((t) => t.content[0]).join('')).toBe('bbcc');
  expect(recentHistory(history, 35).map((t) => t.content[0]).join('')).toBe('cc');
  expect(recentHistory(history, 5)).toEqual([]);
});

test('names the address when nothing is listening', async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = `http://localhost:${closed.port}`;
  await closed.stop(true);
  let error = '';
  await new OllamaAPI().streamChat(
    'hi', [], [], 'qwen3.5-4b', { replyTone: 'friendly', connectionType: 'local' },
    { onChunk: () => {}, onComplete: () => {}, onError: (err) => { error = err.message; } },
    url,
  );
  expect(error).toContain(url);
  expect(error).toContain('Check that it is running');
});

test('starts the model only when the chat will use it', () => {
  const conn = (url: string, enabled = true): LocalConnection => ({
    id: url, type: 'local', label: '', url, enabled, bearerEnabled: false, modelIds: [], tags: [],
  });
  const own = conn('http://127.0.0.1:18080');
  const other = conn('http://127.0.0.1:11434');
  const uses = (mindProvider: 'ollama' | 'claude-code', ...localConnections: LocalConnection[]) =>
    usesFlickyModel({ mindProvider, localConnections });
  expect(uses('ollama', own)).toBe(true);
  expect(uses('ollama', { ...own, enabled: false }, other)).toBe(false);
  expect(uses('ollama', other, own)).toBe(false);
  expect(uses('claude-code', own)).toBe(false);
  expect(uses('ollama')).toBe(false);
});
