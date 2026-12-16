// 내 목소리 모델 파일(Colab에서 만든 4개)을 앱 폴더로 가져오고 불러옵니다.
import { Directory, File, Paths } from 'expo-file-system';
import { InferenceSession, Tensor } from 'onnxruntime-react-native';

import { VoiceEngine, VoiceMeta } from './engine';

export const MODEL_FILES = ['voice.onnx', 'contentvec.onnx', 'swift.onnx', 'voice.json'] as const;
const modelDir = () => new Directory(Paths.document, 'voice-model');

const toPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

/** 고른 파일들 중 이름이 맞는 4개를 앱 폴더에 복사합니다. 빠진 파일 이름을 돌려줍니다. */
export function importModelFiles(picked: { uri: string; name: string }[]): string[] {
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  for (const p of picked) {
    const name = MODEL_FILES.find((m) => p.name === m || p.name.endsWith(m));
    if (!name) continue;
    const dest = new File(dir, name);
    if (dest.exists) dest.delete();
    new File(p.uri).copy(dest);
  }
  return MODEL_FILES.filter((m) => !new File(dir, m).exists);
}

export function hasModel(): boolean {
  const dir = modelDir();
  return dir.exists && MODEL_FILES.every((m) => new File(dir, m).exists);
}

export async function loadEngine(): Promise<VoiceEngine> {
  const dir = modelDir();
  const meta = JSON.parse(await new File(dir, 'voice.json').text()) as VoiceMeta;
  if (!meta.sr) throw new Error('voice.json 내용이 올바르지 않습니다.');
  // 폴드8 같은 최신 폰은 XNNPACK(최적화된 CPU 계산)이 가장 안정적입니다.
  const opts: InferenceSession.SessionOptions = { executionProviders: ['xnnpack', 'cpu'], graphOptimizationLevel: 'all' };
  const open = (name: string) => InferenceSession.create(toPath(new File(dir, name).uri), opts);
  const [vec, f0, voice] = await Promise.all([open('contentvec.onnx'), open('swift.onnx'), open('voice.onnx')]);
  return new VoiceEngine(Tensor, vec, f0, voice, meta);
}
