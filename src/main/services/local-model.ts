import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import type { FlickySettings, LocalConnection } from '../../shared/types';

const run = promisify(execFile);
const MODEL_SERVICE = 'flicky-model';
const MODEL_ADDRESS = /^http:\/\/(127\.0\.0\.1|localhost):18080(\/|$)/;
const START_TIMEOUT_MS = 70_000;
const STOP_TIMEOUT_MS = 3_000;

type MindSettings = Pick<FlickySettings, 'mindProvider' | 'localConnections'>;

let started = false;

export function activeConnection(settings: MindSettings): LocalConnection | undefined {
  if (settings.mindProvider !== 'ollama') return undefined;
  return settings.localConnections?.find((c) => c.enabled);
}

export function usesFlickyModel(settings: MindSettings): boolean {
  return MODEL_ADDRESS.test(activeConnection(settings)?.url ?? '');
}

export async function startFlickyModel(settings: MindSettings): Promise<void> {
  if (process.platform !== 'linux' || !usesFlickyModel(settings)) return;
  started = true;
  try {
    await run('systemctl', ['--user', 'start', MODEL_SERVICE], { timeout: START_TIMEOUT_MS });
  } catch (cause) {
    throw new Error(
      `The local model did not start. See why with: systemctl --user status ${MODEL_SERVICE}`,
      { cause },
    );
  }
}

export function stopFlickyModel(): void {
  if (!started) return;
  try {
    execFileSync('systemctl', ['--user', 'stop', '--no-block', MODEL_SERVICE], { timeout: STOP_TIMEOUT_MS });
  } catch (err) {
    console.error('[Flicky] model stop failed:', err);
  }
}
