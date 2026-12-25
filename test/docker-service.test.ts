import { afterAll, beforeEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { startDocker, stopDocker } from '../src/main/services/docker-service';

const dir = mkdtempSync(join(tmpdir(), 'flicky-docker-'));
const calls = join(dir, 'calls');
const realPath = process.env.PATH;
process.env.PATH = `${dir}:${realPath}`;
afterAll(() => {
  process.env.PATH = realPath;
  rmSync(dir, { recursive: true });
});
beforeEach(() => rmSync(calls, { force: true }));

function fake(name: string, body: string) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}
const state = (value: string) => fake('systemctl', `[ "$1" = show ] && echo ${value} || echo "$*" >> ${calls}`);
const running = (...names: string[]) => fake('docker', `printf '%s\\n' ${names.join(' ')}`);
const made = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '');

test('leaves Docker alone when it was already on', async () => {
  state('active');
  running('flicky-web-1');
  await startDocker();
  stopDocker();
  expect(made()).toBe('');
});

test('stops the Docker it started, but not under a container of another project', async () => {
  state('inactive');
  await startDocker();
  expect(made()).toContain('start docker.service');
  running('my-database', 'flicky-web-1');
  stopDocker();
  expect(made()).not.toContain('stop');
  running('flicky-web-1');
  stopDocker();
  expect(made()).toContain('stop --no-block docker.service docker.socket');
});
