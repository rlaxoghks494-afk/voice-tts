// 자동 테스트(가상 폰)용: EXPO_PUBLIC_SELFTEST=1 로 빌드하면 테스트 모델을 깔고
// 평소처럼 앱이 모델을 열게 한 뒤, 변환까지 한 번 돌려서 결과를 기록(logcat)에 남깁니다.
import { File } from 'expo-file-system';

import type { VoiceEngine } from './voice/engine';
import { modelDir } from './voice/model';
import { convertLong } from './voice/stream';

export const SELFTEST = process.env.EXPO_PUBLIC_SELFTEST === '1';

export async function installSelftestModels() {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const mods: Record<string, number> = {
    'voice.onnx': require('../test/fixtures/voice.onnx'),
    'contentvec.onnx': require('../test/fixtures/contentvec.onnx'),
  };
  for (const [name, mod] of Object.entries(mods)) {
    const [a] = await Asset.loadAsync(mod);
    const dest = new File(dir, name);
    if (dest.exists) dest.delete();
    new File(a.localUri!).copy(dest);
    const { fileSize } = require('../modules/ort-lite') as typeof import('../modules/ort-lite');
    console.log(`SELFTEST installed ${name} asset=${a.localUri} ${fileSize(a.localUri!)} bytes -> ${fileSize(dest.uri)} bytes`);
  }
}

export async function runSelftest(engine: VoiceEngine) {
  try {
    const x = new Float32Array(16000 * 3).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 200 * i) / 16000));
    const t0 = Date.now();
    const y = await convertLong((w, t) => engine.convert(w, { semitones: 0, tailFrames: t }), engine.outHop, x, () => {});
    console.log(`SELFTEST OK convert ${y.length} samples in ${Date.now() - t0} ms`);
  } catch (e: any) {
    console.log(`SELFTEST FAIL convert ${e?.message ?? e}`);
  }
}
