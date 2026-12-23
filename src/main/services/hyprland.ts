import { execFile } from 'child_process';
import { promisify } from 'util';
import { nativeImage, screen } from 'electron';
import type { ScreenCapture } from '../../shared/types';

const run = promisify(execFile);

export const isHyprland =
  process.platform === 'linux' && !!process.env.HYPRLAND_INSTANCE_SIGNATURE;

interface HyprClient {
  address: string;
  pid: number;
  title: string;
}

interface HyprMonitor {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  focused: boolean;
  reserved: [number, number, number, number];
}

async function hyprctl(...args: string[]): Promise<string> {
  const { stdout } = await run('hyprctl', args, { timeout: 2000 });
  return stdout;
}

async function findWindow(title: string): Promise<HyprClient | undefined> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const clients = JSON.parse(await hyprctl('clients', '-j')) as HyprClient[];
    const match = clients.find((c) => c.pid === process.pid && c.title === title);
    if (match) return match;
    await new Promise((r) => setTimeout(r, 30));
  }
  return undefined;
}

export async function placeWindow(
  title: string,
  position: { x: number; y: number },
  opts: { focus?: boolean } = {},
): Promise<void> {
  const client = await findWindow(title);
  if (!client) {
    console.warn(`[Flicky] Hyprland never listed the window "${title}"`);
    return;
  }
  const target = `window = "address:${client.address}"`;
  const x = Math.round(position.x);
  const y = Math.round(position.y);
  await hyprctl('dispatch', `hl.dsp.window.move({ x = ${x}, y = ${y}, ${target} })`);
  if (opts.focus) await hyprctl('dispatch', `hl.dsp.focus({ ${target} })`);
}

export async function bottomRightCorner(
  size: { width: number; height: number },
  gap: number,
): Promise<{ x: number; y: number }> {
  const monitors = JSON.parse(await hyprctl('monitors', '-j')) as HyprMonitor[];
  const monitor = monitors.find((m) => m.focused) ?? monitors[0];
  const [, , right, bottom] = monitor.reserved;
  return {
    x: monitor.x + monitor.width / monitor.scale - right - size.width - gap,
    y: monitor.y + monitor.height / monitor.scale - bottom - size.height - gap,
  };
}

export async function captureCursorDisplay(
  maxDimension: number,
  jpegQuality: number,
): Promise<ScreenCapture[]> {
  const [x, y] = (await hyprctl('cursorpos')).split(',').map(Number);
  const display = screen.getDisplayNearestPoint({ x, y });
  const { bounds } = display;
  const { stdout } = await run(
    'grim',
    ['-t', 'png', '-l', '0', '-g', `${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`, '-'],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 5000 },
  );
  const scale = Math.min(1, maxDimension / Math.max(bounds.width, bounds.height));
  const width = Math.round(bounds.width * scale);
  const height = Math.round(bounds.height * scale);
  const jpeg = nativeImage.createFromBuffer(stdout).resize({ width, height }).toJPEG(jpegQuality);
  if (jpeg.length === 0) return [];
  return [
    {
      dataBase64: jpeg.toString('base64'),
      displayId: display.id,
      imageWidth: width,
      imageHeight: height,
      displayBounds: bounds,
      isCursorScreen: true,
    },
  ];
}
