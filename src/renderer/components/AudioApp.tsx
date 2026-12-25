import { useEffect, useRef, useCallback } from 'react';

const captureWorkletUrl = new URL('../audio-capture-worklet.js', import.meta.url).href;

export function AudioApp() {
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micStartingRef = useRef(false);
  const micStopRequestedRef = useRef(false);
  const micPeakRef = useRef(0);
  const micLevelSentAtRef = useRef(0);

  const ttsRef = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const stopCurrentTts = useCallback(() => {
    const current = ttsRef.current;
    if (!current) return;
    current.audio.pause();
    current.audio.src = '';
    URL.revokeObjectURL(current.url);
    ttsRef.current = null;
  }, []);

  useEffect(() => {
    const ensureGraph = async (): Promise<AudioWorkletNode | null> => {
      if (workletNodeRef.current) return workletNodeRef.current;
      if (micStartingRef.current) return null;
      micStartingRef.current = true;
      micStopRequestedRef.current = false;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, sampleRate: 16000, echoCancellation: true, noiseSuppression: true },
        });
        if (micStopRequestedRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return null;
        }
        const ctx = new AudioContext({ sampleRate: 16000 });
        await ctx.audioWorklet.addModule(captureWorkletUrl);
        const source = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'capture-processor');
        node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
          const pcm = new Int16Array(e.data);
          let sum = 0;
          for (let i = 0; i < pcm.length; i++) {
            const s = pcm[i] / 32768;
            sum += s * s;
          }
          const rms = pcm.length ? Math.sqrt(sum / pcm.length) : 0;
          if (rms > micPeakRef.current) micPeakRef.current = rms;
          const now = performance.now();
          if (now - micLevelSentAtRef.current > 50) {
            micLevelSentAtRef.current = now;
            window.flicky.reportMicLevel(Math.min(1, micPeakRef.current * 4));
            micPeakRef.current = 0;
          }
          window.flicky.sendAudioChunk(e.data);
        };
        source.connect(node);
        node.connect(ctx.destination);
        mediaStreamRef.current = stream;
        audioCtxRef.current = ctx;
        workletNodeRef.current = node;
        return node;
      } catch (err) {
        console.error('[Flicky] Mic capture init failed:', err);
        const e = err as { name?: string; message?: string };
        const friendly =
          e.name === 'NotAllowedError' || e.name === 'SecurityError'
            ? 'microphone access is blocked for Flicky. Allow it in your OS privacy settings.'
            : e.name === 'NotFoundError' || e.name === 'OverconstrainedError'
              ? 'no microphone was found. Plug one in or pick a default input device in your sound settings.'
              : e.name === 'NotReadableError'
                ? 'the microphone is busy or unreadable — another app may be holding it.'
                : `${e.name ?? 'Error'}: ${e.message ?? String(err)}`;
        window.flicky.reportMicError(friendly);
        return null;
      } finally {
        micStartingRef.current = false;
      }
    };

    const startMic = async () => {
      micStopRequestedRef.current = false;
      const node = await ensureGraph();
      if (!node || micStopRequestedRef.current) return;
      node.port.postMessage('start');
    };

    const stopMic = () => {
      micStopRequestedRef.current = true;
      workletNodeRef.current?.port.postMessage('stop');
    };

    const unsubStart = window.flicky.onStartCapture(() => startMic());
    const unsubStop = window.flicky.onStopCapture(() => stopMic());

    const unsubPlayAudio = window.flicky.onPlayAudio(async (audioData) => {
      stopCurrentTts();
      try {
        const blob = new Blob([audioData], { type: 'audio/mpeg' });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        ttsRef.current = { audio, url };
        audio.onended = () => {
          URL.revokeObjectURL(url);
          if (ttsRef.current?.audio === audio) ttsRef.current = null;
        };
        await audio.play();
      } catch (err) {
        console.error('[Flicky] Audio playback failed:', err);
        stopCurrentTts();
      }
    });

    return () => {
      unsubStart();
      unsubStop();
      unsubPlayAudio();
      micStopRequestedRef.current = true;
      workletNodeRef.current?.port.postMessage('stop');
      workletNodeRef.current?.disconnect();
      workletNodeRef.current = null;
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
      void audioCtxRef.current?.close();
      audioCtxRef.current = null;
    };
  }, []);

  useEffect(() => {
    const unsubscribe = window.flicky.onVoiceStateChanged((state) => {
      if (state === 'processing' || state === 'listening') stopCurrentTts();
    });
    return () => {
      unsubscribe();
    };
  }, [stopCurrentTts]);

  return null;
}
