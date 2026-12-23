import { spawn } from 'child_process';
import { tmpdir } from 'os';
import type { ClaudeModel, ConversationTurn, ScreenCapture } from '../../shared/types';
import type { ClaudeStreamCallbacks } from './claude-api';
import { GUIDE_PROMPT } from './prompts';

const TIMEOUT_MS = 90_000;

interface ClaudeCodeEvent {
  type: string;
  event?: { type?: string; delta?: { type?: string; text?: string } };
  is_error?: boolean;
  result?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export function buildUserMessage(
  prompt: string,
  screenshots: ScreenCapture[],
  history: ConversationTurn[],
): string {
  const images = screenshots.flatMap((sc, i) => [
    {
      type: 'text',
      text: `[screen${i}] image is ${sc.imageWidth}x${sc.imageHeight} pixels. top-left is (0,0).`,
    },
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: sc.dataBase64 },
    },
  ]);
  const earlier = history
    .map((t) => `${t.role === 'user' ? 'User' : 'You'}: ${t.content}`)
    .join('\n');
  const text = earlier
    ? `<conversation_so_far>\n${earlier}\n</conversation_so_far>\n\n${prompt}`
    : prompt;
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [...images, { type: 'text', text }] },
  })}\n`;
}

export function parseEvent(line: string): ClaudeCodeEvent | null {
  try {
    return JSON.parse(line) as ClaudeCodeEvent;
  } catch {
    return null;
  }
}

export function textDelta(event: ClaudeCodeEvent): string {
  const delta = event.type === 'stream_event' ? event.event?.delta : undefined;
  return delta?.type === 'text_delta' ? (delta.text ?? '') : '';
}

function loginEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

export class ClaudeCode {
  streamChat(
    prompt: string,
    screenshots: ScreenCapture[],
    history: ConversationTurn[],
    model: ClaudeModel,
    signal: AbortSignal,
    callbacks: ClaudeStreamCallbacks,
  ): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(
        'claude',
        [
          '-p',
          '--input-format', 'stream-json',
          '--output-format', 'stream-json',
          '--include-partial-messages',
          '--verbose',
          '--tools', '',
          '--strict-mcp-config',
          '--setting-sources', '',
          '--disable-slash-commands',
          '--no-session-persistence',
          '--model', model.includes('opus') ? 'opus' : 'sonnet',
          '--system-prompt', GUIDE_PROMPT,
        ],
        { cwd: tmpdir(), env: loginEnv(), signal, timeout: TIMEOUT_MS },
      );

      let buffer = '';
      let stderr = '';
      let result: ClaudeCodeEvent | null = null;
      let settled = false;

      const handleLine = (line: string): void => {
        const event = parseEvent(line);
        if (!event) return;
        const chunk = textDelta(event);
        if (chunk) callbacks.onChunk(chunk);
        if (event.type === 'result') result = event;
      };

      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        resolve();
        if (signal.aborted) return;
        if (error) {
          callbacks.onError(error);
          return;
        }
        if (!result || result.is_error || !result.result) {
          const reason = result?.result || stderr.trim() || 'Claude Code stopped without answering.';
          callbacks.onError(new Error(reason));
          return;
        }
        callbacks.onComplete(result.result, {
          inputTokens: result.usage?.input_tokens ?? 0,
          outputTokens: result.usage?.output_tokens ?? 0,
        });
      };

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data: string) => {
        buffer += data;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        lines.forEach(handleLine);
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (data: string) => {
        stderr = (stderr + data).slice(-500);
      });
      child.on('error', (err: NodeJS.ErrnoException) => {
        finish(
          err.code === 'ENOENT'
            ? new Error('Claude Code was not found. Install it, then run "claude" once to sign in.')
            : err,
        );
      });
      child.on('close', (_code, killedBy) => {
        if (buffer) handleLine(buffer);
        finish(killedBy ? new Error('Claude took too long to answer. Try again.') : undefined);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(buildUserMessage(prompt, screenshots, history));
    });
  }
}
