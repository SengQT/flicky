import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type {
  ChatEntry,
  TranscriptionResult,
  VoiceState,
  Walkthrough,
} from '../../shared/types';

interface Turn {
  id: string;
  user: string;
  ai: string;
  /** Whether the AI portion is still being streamed in. */
  streaming: boolean;
  failed?: boolean;
}

const NEXT_MESSAGE = 'Done. What is the next step?';
const DRAFT_KEY = 'flicky-draft';
const PIN_THRESHOLD_PX = 24;
const TAG_REGEX = /\[(?:POINT|TYPE):[^\]]*\]?/g;

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The transparent floating window that mirrors the live Q/A stream.
 * It subscribes to the same IPC feed the panel uses (transcript updates,
 * response chunks, completed entries) and renders them in a scrollable
 * list. The window chrome itself (size / position / drag) is handled by
 * the main process; this component only draws what's inside.
 */
export function StreamApp() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [voiceState, setVoiceState] = useState<VoiceState>('idle');
  const [walkthrough, setWalkthrough] = useState<Walkthrough | null>(null);
  const [activeStep, setActiveStep] = useState<number | null>(null);
  const [draft, setDraft] = useState(() => localStorage.getItem(DRAFT_KEY) ?? '');
  const pinnedRef = useRef(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** Tracks the in-progress turn so chunks can append to it. */
  const currentIdRef = useRef<string | null>(null);

  // Load existing history once so the stream window isn't empty on open.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [history, memory] = await Promise.all([
          window.flicky.getChatHistory(),
          window.flicky.getMemoryStats(),
        ]);
        if (cancelled) return;
        const remembered = Math.min(history.length, memory.messageCount / 2);
        setTurns(
          history.slice(history.length - remembered).map((h: ChatEntry) => ({
            id: h.id,
            user: h.userText,
            ai: h.assistantText,
            streaming: false,
          })),
        );
      } catch {
        /* non-fatal */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const unsubState = window.flicky.onVoiceStateChanged(setVoiceState);

    const unsubTranscript = window.flicky.onTranscriptUpdate((result: TranscriptionResult) => {
      // A final transcript marks the start of a new turn — seed it with
      // the user text and an empty AI body the chunks will append to.
      if (!result.isFinal) return;
      const id = makeId();
      pinnedRef.current = true;
      currentIdRef.current = id;
      setTurns((prev) => [
        ...prev.map((t) => (t.streaming ? { ...t, streaming: false } : t)),
        { id, user: result.text, ai: '', streaming: true },
      ]);
    });

    const unsubChunk = window.flicky.onAiResponseChunk((chunk: string) => {
      const id = currentIdRef.current;
      if (!id) return;
      setTurns((prev) =>
        prev.map((t) => (t.id === id ? { ...t, ai: t.ai + chunk } : t)),
      );
    });

    const unsubComplete = window.flicky.onAiResponseComplete((fullText: string) => {
      const id = currentIdRef.current;
      if (!id) return;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === id ? { ...t, ai: fullText, streaming: false } : t,
        ),
      );
      currentIdRef.current = null;
    });

    const unsubError = window.flicky.onAiError((message: string) => {
      const id = currentIdRef.current;
      if (!id) return;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === id ? { ...t, ai: message, streaming: false, failed: true } : t,
        ),
      );
      currentIdRef.current = null;
    });

    const unsubWalkthrough = window.flicky.onWalkthrough((w) => {
      setWalkthrough(w);
      if (!w) setActiveStep(null);
    });

    const unsubWalkthroughStep = window.flicky.onWalkthroughStep((i) => {
      setActiveStep(i);
    });

    return () => {
      unsubState();
      unsubTranscript();
      unsubChunk();
      unsubComplete();
      unsubError();
      unsubWalkthrough();
      unsubWalkthroughStep();
    };
  }, []);

  // Auto-scroll to bottom while content grows — but only if the user
  // is already pinned at the bottom. If they've scrolled up to read an
  // earlier turn, we leave their viewport alone instead of yanking them
  // back. The scroll write itself is deferred to rAF so a long token
  // stream doesn't force synchronous layout on every chunk.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !pinnedRef.current) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [turns]);

  useEffect(() => {
    const focusInput = () => inputRef.current?.focus();
    const closeOnEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) window.flicky.closeChat();
    };
    focusInput();
    window.addEventListener('focus', focusInput);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('focus', focusInput);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(DRAFT_KEY, draft);
  }, [draft]);

  const trackScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_THRESHOLD_PX;
  };

  const busy = voiceState === 'processing';
  const listening = voiceState === 'listening';
  const lastTurn = turns[turns.length - 1];

  const send = (e: FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || listening) return;
    window.flicky.ask(text);
    setDraft('');
  };

  const sendOnEnter = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    if (e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  };

  const askNext = () => {
    window.flicky.ask(NEXT_MESSAGE);
    inputRef.current?.focus();
  };

  const startNewChat = () => {
    window.flicky.clearContext();
    setTurns([]);
    currentIdRef.current = null;
    inputRef.current?.focus();
  };


  const statusLabel =
    voiceState === 'listening'
      ? 'listening…'
      : voiceState === 'processing'
        ? 'thinking…'
        : voiceState === 'responding'
          ? 'responding'
          : 'ready';

  return (
    <div className="stream-root">
      <div className="stream-head">
        <span className="title" role="status">Flicky · {statusLabel}</span>
        <button
          className="btn"
          type="button"
          disabled={busy}
          onClick={startNewChat}
        >
          New chat
        </button>
        <button className="btn" type="button" onClick={() => window.flicky.closeChat()}>
          Close
        </button>
      </div>
      <div className="stream-body"
        ref={bodyRef}
        role="log"
        aria-label="Conversation"
        aria-busy={busy}
        tabIndex={0}
        onScroll={trackScroll}
      >
        {walkthrough && walkthrough.steps.length > 1 && (
          <div className="walkthrough-card">
            <div className="walkthrough-head">
              <span className="walkthrough-title">Walkthrough</span>
              <span className="walkthrough-progress">
                {activeStep === null
                  ? `${walkthrough.steps.length} step${walkthrough.steps.length === 1 ? '' : 's'}`
                  : `step ${activeStep + 1} of ${walkthrough.steps.length}`}
              </span>
            </div>
            <ol className="walkthrough-steps">
              {walkthrough.steps.map((s, i) => {
                const state =
                  activeStep === null
                    ? 'pending'
                    : i < activeStep
                      ? 'done'
                      : i === activeStep
                        ? 'active'
                        : 'pending';
                return (
                  <li key={i} className={`walkthrough-step ${state}`}>
                    <span className="walkthrough-num">
                      {state === 'done' ? '✓' : i + 1}
                    </span>
                    <span className="walkthrough-label">{s.label}</span>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
        {turns.length === 0 ? (
          <div className="stream-empty">
            Tell me what you want to do. I look at your screen when you send, then show you one
            step at a time.
          </div>
        ) : (
          turns.map((t) => (
            <div key={t.id} className="stream-turn">
              <div className="stream-label">You</div>
              <div className="stream-user">{t.user}</div>
              <div className="stream-label" style={{ marginTop: 6 }}>
                Flicky
              </div>
              <div className={`stream-ai ${t.failed ? 'failed' : ''}`}>
                {t.ai.replace(TAG_REGEX, '').trim() || (t.streaming ? '' : 'Stopped')}
                {t.streaming && <span className="stream-caret" />}
              </div>
              {t.failed && t === lastTurn && (
                <button className="retry" type="button" onClick={() => window.flicky.ask(t.user)}>
                  Try again
                </button>
              )}
            </div>
          ))
        )}
      </div>
      <form className="composer" onSubmit={send}>
        <label className="visually-hidden" htmlFor="question">
          Your question
        </label>
        <textarea
          id="question"
          ref={inputRef}
          rows={1}
          maxLength={4000}
          placeholder="What do you want to do?"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={sendOnEnter}
        />
        <div className="composer-actions">
          <button
            type="button"
            className="next"
            disabled={busy || listening || !lastTurn || lastTurn.failed}
            onClick={askNext}
          >
            Next step
          </button>
          <button type="submit" className="send" disabled={!draft.trim() || listening}>
            Send
          </button>
        </div>
      </form>
    </div>
  );
}
