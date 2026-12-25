// ════════════════════════════════════════════════════════════════════════
// SmartChef — a spoken message, recorded in the app
//
// The WebView records compressed audio (WebM/Opus), which not every AI
// service takes, while all of them take WAV. So a recording is decoded and
// rewritten as mono 16 kHz 16-bit WAV, the format speech models work in.
//
// The other way to speak is the phone's own dictation (speechBridge.ts).
// ════════════════════════════════════════════════════════════════════════

import { bytesToBase64 } from './gitfs';

export const VOICE_SAMPLE_RATE = 16_000;
/** Long enough for any request, short enough to send from a phone. */
export const MAX_RECORDING_MS = 60_000;

export interface VoiceClip { mimeType: 'audio/wav'; data: string }

/** Samples in -1..1 as a mono 16-bit WAV file. */
export function encodeWav(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const ascii = (at: number, s: string) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => {
    const v = Math.max(-1, Math.min(1, s));
    view.setInt16(44 + i * 2, Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), true);
  });
  return out;
}

async function toWav(recording: Blob): Promise<Uint8Array> {
  const context = new AudioContext();
  try {
    const decoded = await context.decodeAudioData(await recording.arrayBuffer());
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE)), VOICE_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    return encodeWav((await offline.startRendering()).getChannelData(0));
  } finally {
    void context.close();
  }
}

export function canRecord(): boolean {
  return typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
}

export interface Recording {
  /** Ends the recording and gives it back ready to send. */
  stop(): Promise<VoiceClip>;
  /** Ends it and throws it away. */
  cancel(): void;
}

/** Asks for the microphone and starts recording. Rejects with the browser's
 *  own error (NotAllowedError, NotFoundError…) when there is none to use. */
export async function startRecording(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = () => stream.getTracks().forEach((track) => track.stop());
  try {
    const recorder = new MediaRecorder(stream);
    const parts: Blob[] = [];
    recorder.ondataavailable = (e) => { if (e.data.size > 0) parts.push(e.data); };
    const ended = new Promise<void>((resolve) => { recorder.onstop = () => { release(); resolve(); }; });
    const finish = () => { if (recorder.state !== 'inactive') recorder.stop(); };
    recorder.start();
    return {
      async stop() {
        finish();
        await ended;
        return { mimeType: 'audio/wav', data: bytesToBase64(await toWav(new Blob(parts, { type: recorder.mimeType }))) };
      },
      cancel: finish,
    };
  } catch (err) {
    release();
    throw err;
  }
}
