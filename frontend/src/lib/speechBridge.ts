// ════════════════════════════════════════════════════════════════════════
// SmartChef — Renderer-side bridge to the SmartChefSpeech native plugin
// Android-only: opens the phone's own dictation and returns what it heard.
// Works with any AI service, because what comes back is text. Backed by
// SmartChefSpeechPlugin.java, registered in MainActivity.
// ════════════════════════════════════════════════════════════════════════

import { Capacitor, registerPlugin } from '@capacitor/core';

interface SmartChefSpeechPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  /** `text` is empty when the user backed out. */
  recognize(opts: { language: string; prompt: string }): Promise<{ text: string }>;
}

const SmartChefSpeech = registerPlugin<SmartChefSpeechPlugin>('SmartChefSpeech');

export async function hasDictation(): Promise<boolean> {
  if (Capacitor.getPlatform() !== 'android' || !Capacitor.isPluginAvailable('SmartChefSpeech')) return false;
  try { return (await SmartChefSpeech.isAvailable()).available; } catch { return false; }
}

export async function dictate(language: string, prompt: string): Promise<string> {
  return (await SmartChefSpeech.recognize({ language, prompt })).text.trim();
}
