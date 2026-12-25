import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 3_000;
const UNITS = ['docker.service', 'docker.socket', 'containerd.service'];

export const WEB_CONTAINER_PREFIX = 'flicky-web-';

let started = false;

export async function startDocker(): Promise<void> {
  if (process.platform !== 'linux') return;
  const { stdout } = await run('systemctl', ['show', '--property=ActiveState', '--value', 'docker.service'], {
    timeout: START_TIMEOUT_MS,
  });
  if (stdout.trim() === 'active') return;
  started = true;
  await run('systemctl', ['--no-ask-password', 'start', 'docker.service'], { timeout: START_TIMEOUT_MS });
}

export function stopDocker(): void {
  if (!started) return;
  try {
    const names = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { timeout: STOP_TIMEOUT_MS, encoding: 'utf8' });
    const others = names.split('\n').filter((name) => name && !name.startsWith(WEB_CONTAINER_PREFIX));
    if (others.length > 0) {
      console.warn('[Flicky] Docker stays on, other containers are running:', others.join(', '));
      return;
    }
    execFileSync('systemctl', ['--no-ask-password', 'stop', '--no-block', ...UNITS], { timeout: STOP_TIMEOUT_MS });
    started = false;
  } catch (err) {
    console.error('[Flicky] Docker stop failed:', err);
  }
}
