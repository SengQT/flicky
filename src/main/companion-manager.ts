import { app, systemPreferences, shell, desktopCapturer, clipboard } from 'electron';
import { ClaudeAPI } from './services/claude-api';
import { ClaudeCode } from './services/claude-code';
import { OpenAIAPI } from './services/openai-api';
import { OllamaAPI } from './services/ollama-api';
import { activeConnection, startFlickyModel } from './services/local-model';
import { guardAnswer, linksIn, newBait, planSearch, searchWeb, sourceNotes, withPages, type WebResult } from './services/web-search';
import { ElevenLabsTTS } from './services/elevenlabs-tts';
import { createTranscriptionProvider, type TranscriptionProvider } from './services/transcription';
import { captureAllDisplays } from './services/screen-capture';
import { NEXT_MESSAGE } from '../shared/types';
import { parseTypeTags, stripTypeTags } from '../shared/type-tags';
import { typeText, isAccessibilityGranted, promptAccessibility } from './services/auto-typer';
import { ContextManager } from './services/context-manager';
import * as settingsStore from './services/settings-store';
import * as keyStore from './services/key-store';
import * as chatHistory from './services/chat-history-store';
import type {
  VoiceState,
  FlickySettings,
  ClaudeModel,
  OpenAIModel,
  MindProvider,
  GroqTranscriptionModel,
  TranscriptionResult,
  PttMode,
  ScreenCapture,
  ApiKeyName,
  ReasoningDepth,
  ReplyTone,
  MemoryStats,
  ChatEntry,
  StreamVisibility,
  StreamWindowBounds,
  PermissionStatus,
} from '../shared/types';

export interface CompanionCallbacks {
  onVoiceStateChanged: (state: VoiceState) => void;
  onTranscriptUpdate: (result: TranscriptionResult) => void;
  onAiResponseChunk: (chunk: string) => void;
  onAiResponseComplete: (fullText: string) => void;
  /**
   * A turn failed somewhere in mic → transcription → model → TTS.
   * Previously these only went to the console, which on a packaged
   * Windows build means nobody ever saw them — the app just went
   * quiet. Surfaced to the panel / stream so the user learns *why*.
   */
  onError: (message: string) => void;
  onTextCopied: () => void;
  onSettingsChanged: (settings: FlickySettings) => void;
  onMemoryStatsChanged: (stats: MemoryStats) => void;
  onChatEntryAdded: (entry: ChatEntry) => void;
  onStartAudioCapture: () => void;
  onStopAudioCapture: () => void;
  onPlayAudio: (audioBuffer: Buffer) => void;
  onStreamVisibilityChanged: (v: StreamVisibility) => void;
  onCaptureStart: () => Promise<void>;
  onCaptureEnd: () => void;
}

export class CompanionManager {
  private callbacks: CompanionCallbacks;

  private claudeCode = new ClaudeCode();
  private claude: ClaudeAPI;
  private openai: OpenAIAPI;
  private ollama: OllamaAPI;
  private tts: ElevenLabsTTS;
  private context: ContextManager;
  private transcriptionProvider: TranscriptionProvider | null = null;

  private voiceState: VoiceState = 'idle';
  private isRecording = false;

  /** Public read-only view used by main's PTT handler to keep its
   *  toggle state in sync after a failed start. */
  get recording(): boolean {
    return this.isRecording;
  }
  private reRegisterShortcut: ((accel: string) => boolean) | null = null;
  /**
   * Monotonic turn counter. A new PTT press bumps this; any still-running
   * LLM callbacks from the previous turn check if their captured id still
   * matches before they're allowed to mutate shared state.
   */
  private turnId = 0;
  private currentAbort: AbortController | null = null;
  /**
   * If startRecording is in flight, other callers (typically a quick-release
   * stopPushToTalk) await this before deciding whether to stop. Without it,
   * stop can fire before `isRecording` has been flipped true, bail, and
   * leave the mic running forever.
   */
  private pendingStart: Promise<void> | null = null;
  /**
   * Setup's mic check runs capture without a transcription provider.
   * While true, audio chunks are dropped here; the audio window still emits
   * level events that the panel visualises.
   */
  private micTestActive = false;

  constructor(callbacks: CompanionCallbacks) {
    this.callbacks = callbacks;
    this.claude = new ClaudeAPI();
    this.openai = new OpenAIAPI();
    this.ollama = new OllamaAPI();
    this.tts = new ElevenLabsTTS();
    this.context = new ContextManager();
  }

  // ── Settings ─────────────────────────────────────────────────────────

  getSettings(): FlickySettings {
    const stored = settingsStore.getAll();
    return {
      ...stored,
      apiKeyStatus: keyStore.getKeyStatus(),
      encryptionAvailable: keyStore.isEncryptionAvailable(),
    };
  }

  setModel(model: ClaudeModel): void {
    settingsStore.set('selectedModel', model);
    this.emitSettings();
  }

  setOpenAIModel(model: OpenAIModel): void {
    settingsStore.set('selectedOpenAIModel', model);
    this.emitSettings();
  }

  setMindProvider(provider: MindProvider): void {
    settingsStore.set('mindProvider', provider);
    this.emitSettings();
  }

  setReasoningDepth(depth: ReasoningDepth): void {
    settingsStore.set('reasoningDepth', depth);
    this.emitSettings();
  }

  setReplyTone(tone: ReplyTone): void {
    settingsStore.set('replyTone', tone);
    this.emitSettings();
  }

  setVoiceId(id: string): void {
    settingsStore.set('voiceId', id);
    this.emitSettings();
  }

  setVoiceSpeed(speed: number): void {
    settingsStore.set('voiceSpeed', speed);
    this.emitSettings();
  }

  setVoiceStability(stability: number): void {
    settingsStore.set('voiceStability', stability);
    this.emitSettings();
  }

  setSpeakReplies(enabled: boolean): void {
    settingsStore.set('speakReplies', enabled);
    this.emitSettings();
  }

  setGroqModel(model: GroqTranscriptionModel): void {
    settingsStore.set('groqTranscriptionModel', model);
    this.emitSettings();
  }

  setStreamVisibility(v: StreamVisibility): void {
    settingsStore.set('streamVisibility', v);
    this.callbacks.onStreamVisibilityChanged(v);
    this.emitSettings();
  }

  setStreamWindowBounds(b: StreamWindowBounds): void {
    settingsStore.set('streamWindowBounds', b);
    this.emitSettings();
  }

  setShortcutReRegister(fn: (accel: string) => boolean): void {
    this.reRegisterShortcut = fn;
  }

  setPushToTalkShortcut(accelerator: string): void {
    const previous = settingsStore.get('pushToTalkShortcut');
    if (!this.reRegisterShortcut) {
      settingsStore.set('pushToTalkShortcut', accelerator);
      this.emitSettings();
      return;
    }
    const ok = this.reRegisterShortcut(accelerator);
    if (ok) {
      settingsStore.set('pushToTalkShortcut', accelerator);
    } else {
      console.warn('[Flicky] Failed to register shortcut', accelerator, '— reverting to', previous);
      this.reRegisterShortcut(previous);
    }
    this.emitSettings();
  }

  setPttMode(mode: PttMode): void {
    settingsStore.set('pttMode', mode);
    this.emitSettings();
  }

  setAutoTypeEnabled(enabled: boolean): void {
    settingsStore.set('autoTypeEnabled', enabled);
    // Flipping the toggle on is the right moment to nudge the user
    // through the macOS Accessibility prompt — they just expressed
    // intent to grant. No-op on other platforms / when already trusted.
    if (enabled && !isAccessibilityGranted()) {
      promptAccessibility();
    }
    this.emitSettings();
  }

  setLaunchAtLogin(enabled: boolean): void {
    settingsStore.set('launchAtLogin', enabled);
    try {
      app.setLoginItemSettings({ openAtLogin: enabled });
    } catch (err) {
      console.error('[Flicky] setLoginItemSettings failed:', err);
    }
    this.emitSettings();
  }

  completeOnboarding(): void {
    settingsStore.set('onboardingComplete', true);
    this.emitSettings();
  }

  replayOnboarding(): void {
    settingsStore.set('onboardingComplete', false);
    this.emitSettings();
  }

  // ── Context / Memory ─────────────────────────────────────────────────

  clearContext(): void {
    this.context.clear();
    this.emitMemoryStats();
  }

  async compactContext(): Promise<{ ok: boolean; error?: string }> {
    if (!this.context.canCompact()) {
      return { ok: false, error: 'Need at least two exchanges before compacting.' };
    }
    try {
      await this.context.compact(true);
      this.emitMemoryStats();
      return { ok: true };
    } catch (err) {
      this.emitMemoryStats();
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  getMemoryStats(): MemoryStats {
    return this.context.getStats();
  }

  // ── Chat history ─────────────────────────────────────────────────────

  getChatHistory(): ChatEntry[] {
    return chatHistory.getAll();
  }

  clearChatHistory(): void {
    chatHistory.clear();
  }

  // ── API Keys ─────────────────────────────────────────────────────────

  setApiKey(name: ApiKeyName, value: string): void {
    keyStore.setApiKey(name, value);
    this.emitSettings();
  }

  deleteApiKey(name: ApiKeyName): void {
    keyStore.deleteApiKey(name);
    this.emitSettings();
  }

  getApiKeyStatus(): Record<ApiKeyName, boolean> {
    return keyStore.getKeyStatus();
  }

  // ── TTS preview ──────────────────────────────────────────────────────

  async playVoicePreview(voiceId: string): Promise<void> {
    try {
      const buf = await this.tts.synthesize(
        "hi, i'm flicky. i'll be using this voice to talk with you.",
        {
          voiceId,
          speed: settingsStore.get('voiceSpeed'),
          stability: settingsStore.get('voiceStability'),
        },
      );
      this.callbacks.onPlayAudio(buf);
    } catch (err) {
      console.error('[Flicky] voice preview failed:', err);
    }
  }

  // ── Permissions ──────────────────────────────────────────────────────

  async getPermissions(): Promise<PermissionStatus> {
    const perms: PermissionStatus = {
      microphone: true,
      screen: true,
      accessibility: true,
      microphoneStatus: 'unknown',
    };
    if (process.platform === 'darwin') {
      const mic = systemPreferences.getMediaAccessStatus('microphone');
      perms.microphoneStatus = mic;
      perms.microphone = mic === 'granted';
      perms.screen = systemPreferences.getMediaAccessStatus('screen') === 'granted';
      perms.accessibility = isAccessibilityGranted();
    } else if (process.platform === 'win32') {
      // Windows 10/11 gate desktop-app microphone access under
      // Settings → Privacy → Microphone. When it's off, getUserMedia in
      // the audio window fails and Flicky silently hears nothing — the #1
      // "it doesn't work" report. Electron exposes the same status
      // query on Windows, so surface it.
      try {
        const mic = systemPreferences.getMediaAccessStatus('microphone');
        perms.microphoneStatus = mic;
        perms.microphone = mic === 'granted' || mic === 'not-determined';
      } catch (err) {
        console.error('[Flicky] mic status probe failed:', err);
      }
    }
    return perms;
  }

  async requestPermission(kind: string): Promise<void> {
    if (process.platform === 'win32') {
      if (kind === 'microphone') {
        // Deeplink straight to the privacy pane; the toggles there are
        // "Microphone access" and "Let desktop apps access your microphone".
        void shell.openExternal('ms-settings:privacy-microphone');
      }
      return;
    }
    if (process.platform !== 'darwin') return;

    if (kind === 'microphone') {
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'not-determined') {
        await systemPreferences.askForMediaAccess('microphone');
      } else if (status === 'denied' || status === 'restricted') {
        // The OS only shows the prompt once; after denial the user must
        // re-enable us in System Settings. Deeplink straight to the pane.
        shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
        );
      }
      return;
    }

    if (kind === 'accessibility') {
      // Calling with `true` adds Flicky to the Accessibility list and
      // surfaces the OS dialog. The user still has to flip the checkbox
      // themselves; we deeplink to the right pane in case the dialog
      // got dismissed.
      promptAccessibility();
      shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      );
      return;
    }

    if (kind === 'screen') {
      const status = systemPreferences.getMediaAccessStatus('screen');
      if (status === 'not-determined') {
        // No askForMediaAccess equivalent for screen — but actually
        // *attempting* a capture provokes the system prompt the first time.
        try {
          await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1, height: 1 },
          });
        } catch (err) {
          console.error('[Flicky] screen permission probe failed:', err);
        }
      } else if (status === 'denied' || status === 'restricted') {
        shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
        );
      }
    }
  }

  // ── Push-to-Talk Pipeline ────────────────────────────────────────────

  async handlePushToTalk(): Promise<void> {
    if (this.isRecording) await this.stopRecordingAndProcess();
    else await this.startRecording();
  }

  async startPushToTalk(): Promise<void> {
    if (this.isRecording || this.pendingStart) return;
    const p = this.startRecording();
    this.pendingStart = p;
    try {
      await p;
    } finally {
      if (this.pendingStart === p) this.pendingStart = null;
    }
  }

  async stopPushToTalk(): Promise<void> {
    // If a start is still in flight, let it finish so isRecording flips
    // true before we decide whether to stop. Otherwise a quick press/release
    // can race past the start and leak a live mic.
    if (this.pendingStart) {
      try { await this.pendingStart; } catch { /* surfaced inside startRecording */ }
    }
    if (!this.isRecording) return;
    await this.stopRecordingAndProcess();
  }

  // ── Mic check (setup) ────────────────────────────────────────────────

  startMicTest(): void {
    if (this.isRecording || this.micTestActive) return;
    this.micTestActive = true;
    this.callbacks.onStartAudioCapture();
  }

  stopMicTest(): void {
    if (!this.micTestActive) return;
    this.micTestActive = false;
    // Don't yank the mic out from under a real PTT turn that started
    // while the test was running.
    if (!this.isRecording) this.callbacks.onStopAudioCapture();
  }

  async ask(text: string): Promise<void> {
    if (this.isRecording) return;
    this.supersedeTurn();
    this.callbacks.onTranscriptUpdate({ text, isFinal: true });
    await this.answer(text);
  }

  cancelTurn(): void {
    if (this.isRecording) return;
    this.supersedeTurn();
    this.setVoiceState('idle');
  }

  private supersedeTurn(): void {
    // Bump the turn and abort any in-flight work from the previous one
    // so the user's new message supersedes whatever Flicky was doing.
    this.turnId += 1;
    if (this.currentAbort) {
      this.currentAbort.abort();
      this.currentAbort = null;
    }
  }

  private async startRecording(): Promise<void> {
    this.supersedeTurn();

    this.isRecording = true;
    this.setVoiceState('listening');

    const provider = settingsStore.get('transcriptionProvider');
    this.transcriptionProvider = createTranscriptionProvider(provider);

    this.transcriptionProvider.onPartialTranscript = (text) => {
      this.callbacks.onTranscriptUpdate({ text, isFinal: false });
    };

    try {
      await this.transcriptionProvider.start();
      // A setup mic check may already hold the capture open; starting
      // again is harmless (the audio window just re-opens the gate).
      this.micTestActive = false;
      this.callbacks.onStartAudioCapture();
    } catch (err) {
      console.error('Failed to start transcription:', err);
      this.setVoiceState('idle');
      this.isRecording = false;
      this.transcriptionProvider = null;
      this.callbacks.onError(err instanceof Error ? err.message : String(err));
    }
  }

  private async stopRecordingAndProcess(): Promise<void> {
    const myTurnId = this.turnId;
    this.isRecording = false;
    this.callbacks.onStopAudioCapture();

    if (!this.transcriptionProvider) {
      this.setVoiceState('idle');
      return;
    }

    // A failed upload (bad Groq key, offline, 4xx) used to throw straight
    // out of here — nothing caught it, so the voice state stayed stuck on
    // 'listening' and the next PTT press did nothing. Contain it.
    let result: TranscriptionResult;
    try {
      result = await this.transcriptionProvider.stop();
    } catch (err) {
      console.error('Transcription failed:', err);
      this.transcriptionProvider = null;
      if (this.turnId !== myTurnId) return;
      this.setVoiceState('idle');
      this.callbacks.onError(
        `couldn't transcribe that — ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    this.transcriptionProvider = null;
    if (this.turnId !== myTurnId) return;

    if (!result.text.trim()) {
      this.setVoiceState('idle');
      return;
    }

    this.callbacks.onTranscriptUpdate(result);
    await this.answer(result.text);
  }

  private async answer(text: string): Promise<void> {
    const myTurnId = this.turnId;

    this.setVoiceState('processing');
    let screenshots: ScreenCapture[] = [];
    try {
      await this.callbacks.onCaptureStart();
      screenshots = await captureAllDisplays();
    } catch (err) {
      console.error('Screen capture failed:', err);
    } finally {
      this.callbacks.onCaptureEnd();
    }
    if (this.turnId !== myTurnId) return;
    if (screenshots.length === 0) {
      // Almost always means Screen Recording permission is missing on
      // macOS — desktopCapturer returns empty thumbnails in that case.
      // Surface a friendly response instead of letting an empty image
      // 400 the upstream LLM call. Synthesize TTS too so the user
      // hears the error even if their attention is on a different
      // window than the panel.
      const settings = settingsStore.getAll();
      const msg = process.platform === 'darwin'
        ? "i can't see your screen right now — give flicky screen recording permission in system settings, then quit and reopen the app."
        : "i can't see your screen right now — screen capture failed.";
      this.callbacks.onAiResponseChunk(msg);
      this.callbacks.onAiResponseComplete(msg);
      if (settings.speakReplies && keyStore.getKeyStatus().elevenlabs) {
        this.setVoiceState('responding');
        try {
          const audioBuffer = await this.tts.synthesize(msg, {
            voiceId: settings.voiceId,
            speed: settings.voiceSpeed,
            stability: settings.voiceStability,
          });
          this.callbacks.onPlayAudio(audioBuffer);
        } catch (err) {
          console.error('TTS error on screen-capture failure path:', err);
        }
      }
      this.setVoiceState('idle');
      return;
    }

    const settings = settingsStore.getAll();
    const isGuide = settings.mindProvider === 'claude-code';
    const abort = new AbortController();
    this.currentAbort = abort;
    // Stay in 'processing' until TTS audio is ready to play (or the
    // reply completes without TTS). The UI shows its spinner during
    // this state, so this keeps the spinner visible for the full
    // think + stream + synthesize span instead of flashing for a
    // few ms during screenshot capture only.

    // Every side effect below is gated on the turn id. If the user has
    // already started a new PTT by the time an async callback resolves,
    // we drop the callback on the floor — no stale UI mutations, no
    // stale chat entries, no TTS we'd have to kill on arrival.
    const isCurrent = () => this.turnId === myTurnId;

    const mindCallbacks = {
      onChunk: (chunk: string) => {
        if (!isCurrent()) return;
        this.callbacks.onAiResponseChunk(chunk);
      },
      onComplete: async (
        fullText: string,
        usage?: { inputTokens: number; outputTokens: number },
        notes = '',
      ) => {
        if (!isCurrent()) return;
        const cleanText = stripTypeTags(fullText);
        this.callbacks.onAiResponseComplete(cleanText + notes);

        await this.context.recordExchange(text, cleanText, {
          inputTokens: usage?.inputTokens,
          outputTokens: usage?.outputTokens,
        });
        if (!isCurrent()) return;
        this.emitMemoryStats();

        const entry = chatHistory.append({
          userText: text,
          assistantText: cleanText + notes,
        });
        this.callbacks.onChatEntryAdded(entry);

        // [TYPE:...] tags. If the user has opted into auto-typing AND
        // the OS permission is in place, we send the keys directly via
        // the native typer; otherwise we fall back to clipboard handoff.
        // typeText() returns false on any failure so the user is never
        // left with no way to act on the request.
        const typeTexts = isGuide || activeConnection(settings)?.type === 'local' ? [] : parseTypeTags(fullText);
        for (const text of typeTexts) {
          if (!text) continue;
          let autoTyped = false;
          if (settings.autoTypeEnabled) {
            autoTyped = await typeText(text);
          }
          if (!autoTyped) {
            clipboard.writeText(text);
            this.callbacks.onTextCopied();
          }
        }

        if (settings.speakReplies && keyStore.getKeyStatus().elevenlabs) {
          try {
            const audioBuffer = await this.tts.synthesize(cleanText, {
              voiceId: settings.voiceId,
              speed: settings.voiceSpeed,
              stability: settings.voiceStability,
            });
            // User may have started a new turn while TTS was synthesizing;
            // don't play an answer they no longer want to hear.
            if (!isCurrent()) return;
            this.setVoiceState('responding');
            this.callbacks.onPlayAudio(audioBuffer);
          } catch (err) {
            console.error('TTS error:', err);
          }
        }

        if (!isCurrent()) return;
        this.setVoiceState('idle');
      },
      onError: (err: Error) => {
        if (!isCurrent()) return;
        console.error('Mind provider error:', err);
        this.setVoiceState('idle');
        this.callbacks.onError(err.message);
      },
    };

    const mindOptions = {
      reasoningDepth: settings.reasoningDepth,
      replyTone: settings.replyTone,
      signal: abort.signal,
    };

    if (isGuide) {
      await this.claudeCode.streamChat(
        text,
        screenshots,
        this.context.getMessagesForSend(),
        settings.selectedModel,
        abort.signal,
        mindCallbacks,
      );
    } else if (settings.mindProvider === 'openai') {
      await this.openai.streamChat(
        text,
        screenshots,
        this.context.getMessagesForSend(),
        settings.selectedOpenAIModel,
        mindOptions,
        mindCallbacks,
      );
    } else if (settings.mindProvider === 'ollama') {
      const conn = activeConnection(settings);
      if (!conn) {
        mindCallbacks.onError(new Error('No enabled local connection. Add one in Mind → Local.'));
        return;
      }
      try {
        await startFlickyModel(settings);
      } catch (err) {
        mindCallbacks.onError(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!isCurrent()) return;
      const bearerToken = keyStore.getApiKey(`local_${conn.id}`) ?? undefined;
      let model: string;
      if (conn.activeModelId) {
        model = conn.activeModelId;
      } else if (conn.modelIds.length > 0) {
        model = conn.modelIds[0];
      } else {
        const discovered = await this.ollama.getModels(conn.url, bearerToken);
        model = discovered[0] ?? 'llama3';
      }
      const fullModelId = conn.prefixId ? `${conn.prefixId}${model}` : model;
      const history = this.context.getMessagesForSend();
      const isLocal = conn.type === 'local';
      let web: WebResult | null = null;
      let planFailed = false;
      if (isLocal && text !== NEXT_MESSAGE) {
        const local = { baseUrl: conn.url, name: fullModelId, bearerToken };
        try {
          const plan = await planSearch(local, text, history, abort.signal);
          if (plan) web = await searchWeb(local, text, plan, abort.signal);
        } catch (err) {
          console.error('[Flicky] search planning failed:', err);
          planFailed = true;
        }
        if (!isCurrent()) return;
      }
      const pages = web?.pages ?? [];
      const notes = web
        ? sourceNotes(web)
        : planFailed ? '\n\nNot checked. Flicky could not decide if this needs a web search.' : '';
      const bait = newBait();
      const allowedLinks = [...pages.map((p) => p.url), ...linksIn(text)];
      await this.ollama.streamChat(
        web ? withPages(text, web, bait) : text,
        pages.length > 0 ? [] : screenshots,
        history,
        fullModelId,
        { replyTone: mindOptions.replyTone, signal: mindOptions.signal, connectionType: conn.type },
        isLocal
          ? { ...mindCallbacks, onComplete: (answer, usage) => mindCallbacks.onComplete(guardAnswer(answer, allowedLinks, bait), usage, notes) }
          : mindCallbacks,
        conn.url,
        bearerToken,
      );
    } else {
      await this.claude.streamChat(
        text,
        screenshots,
        this.context.getMessagesForSend(),
        settings.selectedModel,
        mindOptions,
        mindCallbacks,
      );
    }

    if (this.currentAbort === abort) this.currentAbort = null;
  }

  handleAudioChunk(buffer: Buffer): void {
    if (!this.isRecording) return;
    this.transcriptionProvider?.sendAudio(buffer);
  }

  // ── Internal ─────────────────────────────────────────────────────────

  private setVoiceState(state: VoiceState): void {
    this.voiceState = state;
    this.callbacks.onVoiceStateChanged(state);
  }

  private emitSettings(): void {
    this.callbacks.onSettingsChanged(this.getSettings());
  }

  private emitMemoryStats(): void {
    this.callbacks.onMemoryStatsChanged(this.context.getStats());
  }
}
