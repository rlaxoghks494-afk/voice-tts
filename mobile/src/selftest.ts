// 자동 테스트(가상 폰)용: EXPO_PUBLIC_SELFTEST=1 로 빌드하면 테스트 모델을 깔고
// 평소처럼 앱이 모델을 열게 한 뒤, 변환까지 한 번 돌려서 결과를 기록(logcat)에 남깁니다.
import { File, Paths } from 'expo-file-system';

import { load16k } from './voice/load';
import { encodeWav } from './voice/wav';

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
    const { copyFile, fileSize } = require('../modules/ort-lite') as typeof import('../modules/ort-lite');
    const n = await copyFile(a.localUri!, dest.uri);
    console.log(`SELFTEST installed ${name} ${fileSize(a.localUri!)} bytes -> copied ${n}, now ${fileSize(dest.uri)} bytes`);
  }
}

export async function runSelftest(engine: VoiceEngine) {
  try {
    // 파일로 저장했다가 다시 읽기 (녹음·TTS 결과를 읽는 것과 같은 길)
    const wav = new File(Paths.cache, 'selftest.wav');
    wav.create({ overwrite: true });
    wav.write(encodeWav(new Float32Array(16000 * 3).map((_, i) => 0.3 * Math.sin((2 * Math.PI * 200 * i) / 16000)), 16000));
    const x = await load16k(wav.uri);
    const x2 = await load16k(wav.uri.replace(/^file:\/\//, ''));
    console.log(`SELFTEST decoded ${x.length} / ${x2.length} samples`);
    // 음높이: 200Hz 소리에서 200Hz가 나와야 합니다 (예전에 float64 출력을 잘못 읽어 쉰 소리가 났음)
    const f0 = await engine.pitch(x, 300);
    const voiced = [...f0].filter((v) => v > 0).sort((a, b) => a - b);
    const med = voiced.length ? voiced[voiced.length >> 1] : 0;
    console.log(`SELFTEST pitch voiced ${voiced.length}/${f0.length} median ${med.toFixed(1)} Hz`);
    if (voiced.length < f0.length * 0.8 || Math.abs(med - 200) > 20) throw new Error(`pitch wrong: ${med}`);
    const t0 = Date.now();
    const y = await convertLong((w, t) => engine.convert(w, { semitones: 0, tailFrames: t }), engine.outHop, x, () => {});
    console.log(`SELFTEST OK convert ${y.length} samples in ${Date.now() - t0} ms`);
    try {
      const { synthesizeToFile } = require('../modules/phone-tts') as typeof import('../modules/phone-tts');
      const tts = await synthesizeToFile('안녕하세요', { language: 'ko-KR' });
      const t = await load16k(tts);
      console.log(`SELFTEST tts ok ${tts} ${t.length} samples`);
    } catch (e: any) {
      console.log(`SELFTEST tts skipped ${e?.message ?? e}`);
    }
  } catch (e: any) {
    console.log(`SELFTEST FAIL convert ${e?.message ?? e}`);
  }
}
