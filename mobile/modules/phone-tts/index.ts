// 폰에 들어 있는 TTS(구글/삼성 음성 엔진)로 글자를 읽어 wav 파일로 저장합니다.
import { requireNativeModule } from 'expo-modules-core';

type PhoneTtsNative = {
  /** wav 파일 경로(file://...)를 돌려줍니다. */
  synthesizeToFile(text: string, language: string, rate: number, pitch: number): Promise<string>;
  maxInputLength(): number;
  voiceName(): string;
};

const native = requireNativeModule<PhoneTtsNative>('PhoneTts');

export function synthesizeToFile(text: string, opts: { language?: string; rate?: number; pitch?: number } = {}): Promise<string> {
  return native.synthesizeToFile(text, opts.language ?? 'ko-KR', opts.rate ?? 1.0, opts.pitch ?? 1.0);
}

export function maxInputLength(): number {
  return native.maxInputLength();
}

/** 마지막으로 읽은 폰 TTS 목소리 (기록용) */
export function voiceName(): string {
  try { return native.voiceName(); } catch { return '?'; }
}
