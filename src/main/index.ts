import { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, shell, nativeImage, Notification } from 'electron';
import path from 'path';
import { CompanionManager } from './companion-manager';
import {
  createPanelWindow,
  createAudioWindow,
  createStreamWindow,
} from './windows';
import { IPC, type StreamVisibility, type StreamWindowBounds, type LocalConnection } from '../shared/types';
import { AUDIO_IPC } from './services/audio-capture';
import * as chatHistory from './services/chat-history-store';
import * as settingsStore from './services/settings-store';
import { setApiKey, getApiKey, deleteApiKey } from './services/key-store';
import { validateApiKey, validateStoredApiKey } from './services/key-validation';
import { OllamaAPI } from './services/ollama-api';
import { initGpuGuard, confirmGpuHealthy } from './services/gpu-guard';
import { bottomRightCorner, isHyprland, placeWindow } from './services/hyprland';
import { startDocker, stopDocker } from './services/docker-service';
import { activeConnection, startFlickyModel, stopFlickyModel } from './services/local-model';
import { randomUUID } from 'crypto';

const CHAT_FLAG = '--chat';
const CHAT_GAP = 24;
const MAX_QUESTION_LENGTH = 4000;
const CAPTURE_SETTLE_MS = 80;

// Prevent multiple instances
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}
// Flicky lives in the tray, so on Windows the natural thing to do when
// you can't find it is to double-click the shortcut again. Without this
// handler that second launch just exited and nothing visible happened —
// which reads as "the app is broken". Surface the panel instead.
app.on('second-instance', (_e, argv) => {
  if (!companion) return;
  if (argv.includes(CHAT_FLAG)) {
    toggleChat();
    return;
  }
  if (panelWindow && !panelWindow.isDestroyed()) {
    if (panelWindow.isMinimized()) panelWindow.restore();
    panelWindow.show();
    panelWindow.focus();
  } else {
    togglePanel();
  }
});

process.on('SIGUSR2', () => {
  if (companion) toggleChat();
});

// Must run before the app is ready: the switches it may set only apply
// pre-ready, and the GPU failure it counts happens during startup, so
// the listener has to exist before then. Gated on the instance lock so
// a duplicate launch that's about to quit never touches the counter.
if (gotLock) {
  initGpuGuard();
}

let tray: Tray | null = null;
let panelWindow: BrowserWindow | null = null;
let activeCaptures = 0;
let audioWindow: BrowserWindow | null = null;
let streamWindow: BrowserWindow | null = null;
let companion: CompanionManager;
let isAppQuitting = false;
let lastVoiceState = 'idle';
/** Perms-poll lifecycle, controlled by panel visibility. */
let permsTimer: ReturnType<typeof setInterval> | null = null;
const startPermsPoll = (): void => {
  if (permsTimer) return;
  const tick = async (): Promise<void> => {
    if (!companion) return;
    const perms = await companion.getPermissions();
    sendToPanel(IPC.PERMISSION_STATUS, perms);
  };
  void tick();
  permsTimer = setInterval(() => { void tick(); }, 5000);
};
const stopPermsPoll = (): void => {
  if (!permsTimer) return;
  clearInterval(permsTimer);
  permsTimer = null;
};

app.on('before-quit', () => { isAppQuitting = true; });

// ── Helpers ────────────────────────────────────────────────────────────

function createTrayIcon(): Electron.NativeImage {
  // Resolve the icon relative to the built JS. In dev that's
  // dist/main/main/ → ../../../assets; in a packaged app the same
  // path resolves inside the asar bundle since assets/** is shipped.
  const assetRoot = path.join(__dirname, '../../../assets');
  const size32 = path.join(assetRoot, 'icons', '32x32.png');
  const size16 = path.join(assetRoot, 'icons', '16x16.png');

  try {
    // Windows renders tray icons from a multi-size .ico crisply at any
    // DPI; a 16px PNG gets upscaled and blurry at 125%/150% scaling.
    if (process.platform === 'win32') {
      const ico = nativeImage.createFromPath(path.join(assetRoot, 'icon.ico'));
      if (!ico.isEmpty()) return ico;
    }

    const primary = process.platform === 'darwin' ? size32 : size16;
    const img = nativeImage.createFromPath(primary);
    if (img.isEmpty()) throw new Error('empty tray icon image');

    // On macOS attach a 2x representation so the tray icon stays
    // crisp on Retina. On Windows/Linux resize to 16 for the tray.
    if (process.platform === 'darwin') {
      const hi = nativeImage.createFromPath(size32);
      if (!hi.isEmpty()) {
        img.addRepresentation({ scaleFactor: 2, buffer: hi.toPNG() });
      }
      return img.resize({ width: 16, height: 16 });
    }
    return img.resize({ width: 16, height: 16 });
  } catch (err) {
    console.error('[Flicky] tray icon load failed, using fallback:', err);
    // Generated fallback — cornflower-blue filled circle so the tray
    // entry is still clickable even if the PNGs are missing.
    const size = 32;
    const canvas = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cx = size / 2, cy = size / 2, r = size / 2 - 2;
        const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
        const i = (y * size + x) * 4;
        if (dist <= r) {
          canvas[i] = 100;
          canvas[i + 1] = 149;
          canvas[i + 2] = 237;
          canvas[i + 3] = 255;
        }
      }
    }
    return nativeImage.createFromBuffer(canvas, { width: size, height: size });
  }
}

function sendToPanel(channel: string, ...args: unknown[]): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    panelWindow.webContents.send(channel, ...args);
  }
}

function sendToAudio(channel: string, ...args: unknown[]): void {
  if (audioWindow && !audioWindow.isDestroyed()) {
    audioWindow.webContents.send(channel, ...args);
  }
}

function sendToStream(channel: string, ...args: unknown[]): void {
  if (streamWindow && !streamWindow.isDestroyed()) {
    streamWindow.webContents.send(channel, ...args);
  }
}

function reportError(message: string): void {
  sendToPanel(IPC.AI_ERROR, message);
  sendToStream(IPC.AI_ERROR, message);
}

function sendToAll(channel: string, ...args: unknown[]): void {
  sendToPanel(channel, ...args);
  sendToAudio(channel, ...args);
  sendToStream(channel, ...args);
}

// ── App Lifecycle ──────────────────────────────────────────────────────

app.whenReady().then(() => {
  confirmGpuHealthy();

  // Initialize companion manager
  companion = new CompanionManager({
    onVoiceStateChanged: (state) => {
      lastVoiceState = state;
      sendToAll(IPC.VOICE_STATE_CHANGED, state);
      updateStreamForVoiceState(state);
    },
    onTranscriptUpdate: (result) => {
      sendToPanel(IPC.TRANSCRIPT_UPDATE, result);
      sendToStream(IPC.TRANSCRIPT_UPDATE, result);
    },
    onAiResponseChunk: (chunk) => {
      sendToPanel(IPC.AI_RESPONSE_CHUNK, chunk);
      sendToStream(IPC.AI_RESPONSE_CHUNK, chunk);
    },
    onAiResponseComplete: (text) => {
      sendToPanel(IPC.AI_RESPONSE_COMPLETE, text);
      sendToStream(IPC.AI_RESPONSE_COMPLETE, text);
    },
    onError: reportError,
    onTextCopied: notifyTextCopied,
    onSettingsChanged: (s) => sendToPanel(IPC.SETTINGS_CHANGED, s),
    onMemoryStatsChanged: (stats) => sendToPanel(IPC.MEMORY_STATS, stats),
    onChatEntryAdded: (entry) => sendToPanel(IPC.CHAT_ENTRY_ADDED, entry),
    onStartAudioCapture: () => sendToAudio(AUDIO_IPC.START_CAPTURE),
    onStopAudioCapture: () => sendToAudio(AUDIO_IPC.STOP_CAPTURE),
    onPlayAudio: (buf) => sendToAudio('play-audio', buf),
    onStreamVisibilityChanged: (v) => applyStreamVisibility(v),
    onCaptureStart: hideChatForCapture,
    onCaptureEnd: showChatAfterCapture,
  });

  // Create tray
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Flicky');

  console.log('[Flicky] Tray created, registering click handler...');

  tray.on('click', () => togglePanel());
  tray.on('double-click', () => togglePanel());

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Panel', click: () => { console.log('[Flicky] Show Panel menu clicked'); togglePanel(); } },
      { type: 'separator' },
      { label: 'Quit Flicky', click: () => app.quit() },
    ]),
  );

  audioWindow = createAudioWindow();
  audioWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[Flicky] audio window stopped:', details.reason);
    if (!isAppQuitting) reportError('Sound and microphone stopped working. Restart Flicky.');
  });

  // Stream window is created lazily — the default `streamVisibility:'off'`
  // means a fresh-install user used to have an entire Chromium renderer
  // running in the background just to receive IPC nobody would ever see.
  applyStreamVisibility(companion.getSettings().streamVisibility);

  // Sync the OS login-item state with our stored preference. Handles
  // the case where the user disables the login item externally (e.g.
  // via System Settings) — next launch reconciles the two.
  // Skipped in dev: unpackaged it would register the bare electron
  // binary as a startup item.
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: companion.getSettings().launchAtLogin });
    } catch (err) {
      console.error('[Flicky] initial setLoginItemSettings failed:', err);
    }
  }

  // Register global push-to-talk shortcut.
  //
  // Two modes, chosen by the `pttMode` setting:
  //   'hold'   — Windows/Linux only. globalShortcut fires repeatedly on
  //              OS key-repeat while the accelerator is held; we start on
  //              the first fire and stop after 250 ms of silence (release).
  //   'toggle' — first tap starts, second tap stops. Required on macOS,
  //              where globalShortcut fires exactly once per press and
  //              Electron exposes no key-up event.
  //
  // On macOS we always behave as 'toggle' regardless of the stored setting,
  // so a user who set 'hold' on another platform doesn't get a stuck mic.
  const isMac = process.platform === 'darwin';
  let pttDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pttActive = false;
  /** Number of accelerator fires seen during the current hold. */
  let pttFireCount = 0;
  let currentShortcut = '';
  /** Setup's "press your shortcut" check — see IPC.PTT_TEST_START. */
  let pttTestMode = false;

  // 'hold' timing. The OS doesn't start auto-repeating a held key until
  // its repeat-delay elapses — on Windows that's 250 ms at the fastest
  // setting and 1 s at the slowest (default ≈ 500 ms). The old fixed
  // 250 ms silence window therefore expired *before the first repeat
  // ever arrived*: recording stopped after a quarter second, a useless
  // sliver of audio went to Whisper, then the repeat kicked in and
  // started a brand-new turn — over and over while the key was held.
  // Give the first repeat a generous window; once repeats are flowing
  // (~30 Hz) a tight window is plenty.
  const PTT_HOLD_INITIAL_GRACE_MS = 1100;
  const PTT_HOLD_REPEAT_GRACE_MS = 250;

  const pttHandler = () => {
    // Setup verification: prove the binding reaches us without
    // actually opening the mic.
    sendToPanel(IPC.PTT_SHORTCUT_FIRED);
    if (pttTestMode) return;

    const mode = isMac ? 'toggle' : companion.getSettings().pttMode;

    if (mode === 'toggle') {
      if (!pttActive) {
        pttActive = true;
        // If startPushToTalk's underlying transcription provider fails
        // to initialise, companion silently flips isRecording back to
        // false. Reconcile the local toggle so the next tap retries
        // the start path instead of issuing a stop on nothing.
        void companion.startPushToTalk().then(() => {
          pttActive = companion.recording;
        });
      } else {
        pttActive = false;
        void companion.stopPushToTalk().then(() => {
          pttActive = companion.recording;
        });
      }
      return;
    }

    // 'hold' mode (Windows/Linux): rely on key-repeat, debounce on silence.
    if (pttDebounceTimer) {
      clearTimeout(pttDebounceTimer);
      pttDebounceTimer = null;
    }
    if (!pttActive) {
      pttActive = true;
      pttFireCount = 0;
      void companion.startPushToTalk();
    }
    pttFireCount += 1;
    const grace = pttFireCount === 1 ? PTT_HOLD_INITIAL_GRACE_MS : PTT_HOLD_REPEAT_GRACE_MS;
    pttDebounceTimer = setTimeout(() => {
      pttActive = false;
      pttFireCount = 0;
      pttDebounceTimer = null;
      void companion.stopPushToTalk();
    }, grace);
  };

  ipcMain.on(IPC.PTT_TEST_START, () => { pttTestMode = true; });
  ipcMain.on(IPC.PTT_TEST_STOP, () => { pttTestMode = false; });

  function registerPttShortcut(accelerator: string): boolean {
    const previous = currentShortcut;
    try {
      if (previous) globalShortcut.unregister(previous);
      const ok = globalShortcut.register(accelerator, pttHandler);
      if (ok) {
        currentShortcut = accelerator;
        return true;
      }
    } catch (err) {
      console.error('[Flicky] shortcut register failed:', err);
    }
    // Failure path: always try to restore the last-known-good binding so
    // the user isn't left without any shortcut at all, even when the
    // failing register call used the same accelerator as before.
    if (previous) {
      try {
        globalShortcut.register(previous, pttHandler);
        currentShortcut = previous;
      } catch (err) {
        console.error('[Flicky] shortcut rollback failed:', err);
        currentShortcut = '';
      }
    }
    return false;
  }

  registerPttShortcut(companion.getSettings().pushToTalkShortcut);
  companion.setShortcutReRegister(registerPttShortcut);

  function suspendPttShortcut(): void {
    if (currentShortcut) {
      try { globalShortcut.unregister(currentShortcut); } catch { /* no-op */ }
    }
  }
  function resumePttShortcut(): void {
    const desired = companion.getSettings().pushToTalkShortcut;
    registerPttShortcut(desired);
  }
  ipcMain.on(IPC.SUSPEND_PUSH_TO_TALK_SHORTCUT, () => suspendPttShortcut());
  ipcMain.on(IPC.RESUME_PUSH_TO_TALK_SHORTCUT, () => resumePttShortcut());

  // ── IPC Handlers ───────────────────────────────────────────────────

  ipcMain.on(IPC.ASK, (_e, text: unknown) => {
    if (typeof text !== 'string' || !text.trim()) return;
    void companion.ask(text.trim().slice(0, MAX_QUESTION_LENGTH));
  });
  ipcMain.on(IPC.CLOSE_CHAT, () => closeChat());

  ipcMain.handle(IPC.GET_SETTINGS, () => companion.getSettings());
  ipcMain.handle(IPC.GET_PERMISSIONS, () => companion.getPermissions());
  ipcMain.handle(IPC.GET_APP_VERSION, () => app.getVersion());
  ipcMain.handle(IPC.VALIDATE_API_KEY, (_e, name, key: string) => validateApiKey(name, key));
  ipcMain.handle(IPC.VALIDATE_STORED_API_KEY, (_e, name) => validateStoredApiKey(name));

  // Setup mic check: capture runs, levels flow to the panel, nothing is
  // transcribed. The audio window owns the mic; relay its telemetry here.
  ipcMain.on(IPC.MIC_TEST_START, () => companion.startMicTest());
  ipcMain.on(IPC.MIC_TEST_STOP, () => companion.stopMicTest());
  ipcMain.on(IPC.MIC_LEVEL, (_e, level: number) => sendToPanel(IPC.MIC_LEVEL, level));
  ipcMain.on(IPC.MIC_ERROR, (_e, message: string) => {
    console.error('[Flicky] mic capture error:', message);
    sendToPanel(IPC.MIC_ERROR, message);
    sendToPanel(IPC.AI_ERROR, `microphone unavailable — ${message}`);
  });

  ipcMain.on(IPC.SET_MODEL, (_e, model) => companion.setModel(model));
  ipcMain.on(IPC.SET_OPENAI_MODEL, (_e, model) => companion.setOpenAIModel(model));
  ipcMain.on(IPC.SET_MIND_PROVIDER, (_e, provider) => companion.setMindProvider(provider));
  ipcMain.on(IPC.SET_REASONING_DEPTH, (_e, depth) => companion.setReasoningDepth(depth));
  ipcMain.on(IPC.SET_REPLY_TONE, (_e, tone) => companion.setReplyTone(tone));
  ipcMain.on(IPC.SET_VOICE_ID, (_e, id) => companion.setVoiceId(id));
  ipcMain.on(IPC.SET_VOICE_SPEED, (_e, speed) => companion.setVoiceSpeed(speed));
  ipcMain.on(IPC.SET_VOICE_STABILITY, (_e, stab) => companion.setVoiceStability(stab));
  ipcMain.on(IPC.SET_SPEAK_REPLIES, (_e, enabled) => companion.setSpeakReplies(enabled));
  ipcMain.on(IPC.SET_LAUNCH_AT_LOGIN, (_e, enabled) => companion.setLaunchAtLogin(enabled));
  ipcMain.on(IPC.SET_PUSH_TO_TALK_SHORTCUT, (_e, accel: string) => companion.setPushToTalkShortcut(accel));
  ipcMain.on(IPC.SET_PTT_MODE, (_e, mode) => companion.setPttMode(mode));
  ipcMain.on(IPC.SET_AUTO_TYPE_ENABLED, (_e, enabled: boolean) => companion.setAutoTypeEnabled(enabled));
  ipcMain.on(IPC.SET_STREAM_VISIBILITY, (_e, v: StreamVisibility) => companion.setStreamVisibility(v));
  ipcMain.on(IPC.SET_STREAM_WINDOW_BOUNDS, (_e, b: StreamWindowBounds) => companion.setStreamWindowBounds(b));
  // (clearStream used to be a needless renderer→main→same-renderer
  // round trip — the stream's "clear" button now updates its own
  // state directly, no IPC.)
  ipcMain.on(IPC.REQUEST_PERMISSION, (_e, kind) => companion.requestPermission(kind));
  ipcMain.on(IPC.OPEN_EXTERNAL, (_e, url) => shell.openExternal(url));
  ipcMain.on(IPC.QUIT_APP, () => app.quit());
  ipcMain.on(IPC.REPLAY_ONBOARDING, () => companion.replayOnboarding());
  ipcMain.on(IPC.COMPLETE_ONBOARDING, () => companion.completeOnboarding());
  ipcMain.on(IPC.SET_GROQ_MODEL, (_e, model) => companion.setGroqModel(model));
  ipcMain.on(IPC.CLEAR_CONTEXT, () => {
    companion.cancelTurn();
    companion.clearContext();
  });
  ipcMain.handle(IPC.COMPACT_CONTEXT, () => companion.compactContext());
  ipcMain.on(IPC.PLAY_VOICE_PREVIEW, (_e, voiceId) => { void companion.playVoicePreview(voiceId); });
  ipcMain.handle(IPC.GET_MEMORY_STATS, () => companion.getMemoryStats());
  ipcMain.handle(IPC.GET_CHAT_HISTORY, () => companion.getChatHistory());
  ipcMain.on(IPC.CLEAR_CHAT_HISTORY, () => companion.clearChatHistory());

  // API Key Management
  ipcMain.on(IPC.SET_API_KEY, (_e, name, value) => companion.setApiKey(name, value));
  ipcMain.on(IPC.DELETE_API_KEY, (_e, name) => companion.deleteApiKey(name));
  ipcMain.handle(IPC.GET_API_KEY_STATUS, () => companion.getApiKeyStatus());

  // Local Connection Management
  const ollamaAPI = new OllamaAPI();

  function emitLocalConnections(): void {
    const settings = companion.getSettings();
    sendToPanel(IPC.SETTINGS_CHANGED, settings);
  }

  ipcMain.handle(IPC.GET_LOCAL_CONNECTIONS, () => {
    return settingsStore.get('localConnections') ?? [];
  });

  ipcMain.handle(IPC.ADD_LOCAL_CONNECTION, (_e, conn: Omit<LocalConnection, 'id'>) => {
    const connections = settingsStore.get('localConnections') ?? [];
    const newConn: LocalConnection = { ...conn, id: randomUUID() };
    settingsStore.set('localConnections', [...connections, newConn]);
    emitLocalConnections();
    return newConn;
  });

  ipcMain.handle(IPC.UPDATE_LOCAL_CONNECTION, (_e, id: string, patch: Partial<LocalConnection>) => {
    const connections = settingsStore.get('localConnections') ?? [];
    const updated = connections.map((c) => (c.id === id ? { ...c, ...patch, id } : c));
    settingsStore.set('localConnections', updated);
    emitLocalConnections();
  });

  ipcMain.handle(IPC.DELETE_LOCAL_CONNECTION, (_e, id: string) => {
    const connections = settingsStore.get('localConnections') ?? [];
    settingsStore.set('localConnections', connections.filter((c) => c.id !== id));
    try { deleteApiKey(`local_${id}`); } catch { /* key may not exist */ }
    emitLocalConnections();
  });

  ipcMain.handle(IPC.TEST_LOCAL_CONNECTION, (_e, url: string, bearerToken?: string) => {
    return ollamaAPI.testConnection(url, bearerToken);
  });

  ipcMain.handle(IPC.SET_LOCAL_CONNECTION_KEY, (_e, id: string, token: string) => {
    setApiKey(`local_${id}`, token);
  });

  ipcMain.handle(IPC.DELETE_LOCAL_CONNECTION_KEY, (_e, id: string) => {
    try { deleteApiKey(`local_${id}`); } catch { /* key may not exist */ }
  });

  // Ollama Model Management
  ipcMain.handle(IPC.GET_OLLAMA_MODELS, (_e, url: string, bearerToken?: string) => {
    return ollamaAPI.getModelDetails(url, bearerToken);
  });

  ipcMain.on(IPC.PULL_OLLAMA_MODEL, (event, url: string, modelTag: string, bearerToken?: string) => {
    const controller = new AbortController();
    ollamaAPI.pullModel(
      url,
      modelTag,
      bearerToken,
      (progress) => { event.sender.send(IPC.OLLAMA_PULL_PROGRESS, progress); },
      controller.signal,
    ).then(() => {
      event.sender.send(IPC.OLLAMA_PULL_COMPLETE, { model: modelTag });
    }).catch((err: Error) => {
      if (err.name !== 'AbortError') {
        event.sender.send(IPC.OLLAMA_PULL_ERROR, { error: err.message });
      }
    });
  });

  ipcMain.handle(IPC.DELETE_OLLAMA_MODEL, (_e, url: string, modelName: string, bearerToken?: string) => {
    return ollamaAPI.deleteModel(url, modelName, bearerToken);
  });

  ipcMain.handle(IPC.CREATE_OLLAMA_MODEL, (_e, url: string, modelTag: string, modelfileJson: string, bearerToken?: string) => {
    return ollamaAPI.createModel(url, modelTag, modelfileJson, bearerToken);
  });

  // Audio capture: relay chunks from the audio window to companion
  ipcMain.on(AUDIO_IPC.AUDIO_CHUNK, (_e, buffer: Buffer) => {
    companion.handleAudioChunk(buffer);
  });

  // Perms poll lifecycle is hoisted to module scope above; togglePanel()
  // wires it to the panel window's show/hide events on first creation.

  if (process.argv.includes(CHAT_FLAG)) openChat();
  else togglePanel();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  companion?.cancelTurn();
  stopFlickyModel();
  stopDocker();
  // Drain any pending chat-history writes before exit.
  chatHistory.flushSync();
});

// macOS: don't quit when all windows are closed (tray app)
app.on('window-all-closed', () => {
  // Don't quit — this is a tray app
});

// ── Window Management ──────────────────────────────────────────────────

/** When the panel last lost focus — see togglePanel. */
let panelBlurredAt = 0;

function togglePanel(): void {
  if (panelWindow && !panelWindow.isDestroyed()) {
    // On Windows, clicking the tray icon blurs the panel *before* our
    // click handler runs, so `isFocused()` was always false and the tray
    // could only ever show the panel, never hide it. Treat a blur in the
    // last few hundred ms as "was focused when you clicked".
    const recentlyFocused = Date.now() - panelBlurredAt < 400;
    if (panelWindow.isVisible() && !panelWindow.isMinimized() && (panelWindow.isFocused() || recentlyFocused)) {
      panelWindow.hide();
      return;
    }
    if (panelWindow.isMinimized()) panelWindow.restore();
    panelWindow.show();
    panelWindow.focus();
    return;
  }

  panelWindow = createPanelWindow();
  panelWindow.on('blur', () => { panelBlurredAt = Date.now(); });
  panelWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[Flicky] Panel FAILED to load:', code, desc, url);
  });
  panelWindow.on('close', (e) => {
    // Don't destroy on close — hide so reopening is instant and keeps state.
    if (!isAppQuitting) {
      e.preventDefault();
      panelWindow?.hide();
    }
  });
  // Permissions polling is only useful while the banner can render.
  panelWindow.on('show', startPermsPoll);
  panelWindow.on('hide', stopPermsPoll);

  panelWindow.show();
  panelWindow.focus();
}

function notifyTextCopied(): void {
  const keys = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V';
  const notification = new Notification({
    title: 'Flicky',
    body: `Text copied. Press ${keys} to paste it.`,
  });
  notification.on('failed', (_e, error) => {
    console.error('[Flicky] paste notification failed:', error);
  });
  notification.show();
}

function logHyprlandError(err: unknown): void {
  console.error('[Flicky] Hyprland command failed:', err);
}

/**
 * Lazily create the stream window. Returns the live BrowserWindow.
 * The window is destroyed (not hidden) when the user sets visibility
 * back to 'off', so calling this again will spin up a fresh instance.
 */
function ensureStreamWindow(): BrowserWindow {
  if (streamWindow && !streamWindow.isDestroyed()) return streamWindow;
  const bounds = companion.getSettings().streamWindowBounds;
  streamWindow = createStreamWindow(bounds);
  streamWindow.on('close', (e) => {
    if (!isAppQuitting) {
      e.preventDefault();
      closeChat();
    }
  });
  if (!isHyprland) {
    streamWindow.on('moved', persistStreamBounds);
    streamWindow.on('resized', persistStreamBounds);
  }
  return streamWindow;
}

function openChat(): void {
  companion.setStreamVisibility('always');
  const settings = settingsStore.getAll();
  if (activeConnection(settings)?.type === 'local') {
    startDocker().catch((err: Error) => console.error('[Flicky] Docker start failed:', err));
  }
  startFlickyModel(settings).catch((err: Error) => {
    console.error('[Flicky] model start failed:', err);
    reportError(err.message);
  });
  const win = ensureStreamWindow();
  win.show();
  win.focus();
  if (!isHyprland) return;
  const [width, height] = win.getSize();
  bottomRightCorner({ width, height }, CHAT_GAP)
    .then((corner) => placeWindow('Flicky Stream', corner, { focus: true }))
    .catch(logHyprlandError);
}

function closeChat(): void {
  companion.cancelTurn();
  companion.setStreamVisibility('off');
}

function toggleChat(): void {
  if (streamWindow && !streamWindow.isDestroyed() && streamWindow.isFocused()) closeChat();
  else openChat();
}

async function setChatOpacity(opacity: 0 | 1): Promise<void> {
  if (!streamWindow || streamWindow.isDestroyed()) return;
  await streamWindow.webContents
    .executeJavaScript(`document.documentElement.style.opacity = '${opacity}'; undefined`)
    .catch(() => {});
}

async function hideChatForCapture(): Promise<void> {
  activeCaptures += 1;
  if (!streamWindow || streamWindow.isDestroyed() || !streamWindow.isVisible()) return;
  await setChatOpacity(0);
  await new Promise((r) => setTimeout(r, CAPTURE_SETTLE_MS));
}

function showChatAfterCapture(): void {
  activeCaptures -= 1;
  if (activeCaptures === 0) void setChatOpacity(1);
}

function destroyStreamWindow(): void {
  if (!streamWindow) return;
  if (!streamWindow.isDestroyed()) {
    // The 'close' handler intercepts user closes and re-shows + flips the
    // visibility setting; we want a real teardown here, so destroy directly.
    streamWindow.destroy();
  }
  streamWindow = null;
}

/**
 * Show or hide the stream window based on the current visibility
 * setting. 'responses' mode is refined further by updateStreamForVoiceState
 * which flicks it on when Flicky is thinking / speaking.
 */
function applyStreamVisibility(v: StreamVisibility): void {
  if (v === 'off') {
    destroyStreamWindow();
    return;
  }
  if (v === 'always') {
    ensureStreamWindow().showInactive();
    return;
  }
  // 'responses' — reconcile with whatever Flicky is currently doing
  // so switching *into* this mode immediately reflects the real state.
  // We don't pre-create the window here; updateStreamForVoiceState will
  // spin it up the first time something happens worth showing.
  updateStreamForVoiceState(lastVoiceState);
}

function updateStreamForVoiceState(state: string): void {
  const v = companion.getSettings().streamVisibility;
  if (v !== 'responses') return;
  const active =
    state === 'listening' ||
    state === 'processing' ||
    state === 'responding';
  if (active) {
    ensureStreamWindow().showInactive();
  } else if (state === 'idle') {
    if (streamWindow && !streamWindow.isDestroyed()) streamWindow.hide();
  }
}

function persistStreamBounds(): void {
  if (!streamWindow || streamWindow.isDestroyed()) return;
  const [x, y] = streamWindow.getPosition();
  const [width, height] = streamWindow.getSize();
  companion.setStreamWindowBounds({ x, y, width, height });
}
