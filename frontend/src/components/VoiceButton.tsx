import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isElectron } from '../lib/electronBridge';
import { dictate, hasDictation } from '../lib/speechBridge';
import { canRecord, MAX_RECORDING_MS, startRecording, type Recording, type VoiceClip } from '../lib/voiceInput';

const ROUND = 'shrink-0 inline-flex h-11 w-11 items-center justify-center rounded-full transition-colors disabled:opacity-40';

/** The ways to speak a message: a recording for the AI service, and the
 *  phone's own dictation, which gives text and so works with any service. */
export default function VoiceButton({ canSend, language, disabled, onClip, onText, onError }: {
  /** Whether the AI service in use can take a recording. */
  canSend: boolean;
  language: string;
  disabled?: boolean;
  onClip: (clip: VoiceClip) => void;
  onText: (text: string) => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [dictation, setDictation] = useState(false);
  const [recording, setRecording] = useState<Recording | null>(null);
  const [starting, setStarting] = useState(false);
  const current = useRef<Recording | null>(null);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    void hasDictation().then((yes) => { if (!gone.current) setDictation(yes); });
    // Leaving the screen must also release the microphone.
    return () => { gone.current = true; current.current?.cancel(); };
  }, []);

  const hold = (next: Recording | null) => { current.current = next; setRecording(next); };

  const stop = async () => {
    const active = current.current;
    if (!active) return;
    hold(null);
    try {
      const clip = await active.stop();
      if (!gone.current) onClip(clip);
    } catch (err) {
      console.error('Recording failed:', err);
      onError(t('voice.failed'));
    }
  };
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => {
    if (!recording) return;
    const id = setTimeout(() => void stopRef.current(), MAX_RECORDING_MS);
    return () => clearTimeout(id);
  }, [recording]);

  const start = async () => {
    setStarting(true);
    try {
      const started = await startRecording();
      if (gone.current) started.cancel();
      else hold(started);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      onError(t(name === 'NotAllowedError' ? 'voice.denied' : name === 'NotFoundError' ? 'voice.noMicrophone' : 'voice.failed'));
    } finally {
      setStarting(false);
    }
  };

  const useDictation = async () => {
    try {
      const text = await dictate(language, t('planner.assistant.placeholder'));
      if (text) onText(text);
    } catch (err) {
      console.error('Dictation failed:', err);
      onError(t('voice.failed'));
    }
  };

  if (recording) {
    return (
      <>
        <button type="button" onClick={() => { recording.cancel(); hold(null); }} aria-label={t('voice.cancel')} title={t('voice.cancel')} className={`${ROUND} text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800`}>
          <span className="material-symbols-outlined text-[20px]">close</span>
        </button>
        <button type="button" onClick={() => void stop()} aria-label={t('voice.stop')} title={t('voice.stop')} className={`${ROUND} animate-pulse bg-red-600 text-white`}>
          <span className="material-symbols-outlined text-[20px]">stop</span>
        </button>
        <span role="status" className="text-xs font-bold text-red-600 dark:text-red-400">{t('voice.recording')}</span>
      </>
    );
  }
  const quiet = 'inline-flex h-11 items-center gap-1.5 rounded-full bg-primary/10 px-4 text-xs font-bold text-primary transition-colors hover:bg-primary/20 disabled:opacity-40';
  return (
    <>
      {canSend && canRecord() && (
        <button type="button" onClick={() => void start()} disabled={disabled || starting} className={quiet}>
          <span className="material-symbols-outlined text-[20px]">mic</span>
          {t('voice.record')}
        </button>
      )}
      {dictation && (
        <button type="button" onClick={() => void useDictation()} disabled={disabled} title={t('voice.dictateTitle')} className={quiet}>
          <span className="material-symbols-outlined text-[20px]">keyboard</span>
          {t('voice.dictate')}
        </button>
      )}
      {!canSend && !dictation && isElectron() && (
        <button type="button" onClick={() => onError(t('voice.dictateHint'))} disabled={disabled} title={t('voice.dictateHint')} className={quiet}>
          <span className="material-symbols-outlined text-[20px]">mic</span>
          {t('voice.record')}
        </button>
      )}
    </>
  );
}
