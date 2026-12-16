// 내 목소리 모델 파일(Colab에서 만든 4개)을 앱 폴더로 가져오고 불러옵니다.
import { Directory, File, Paths } from 'expo-file-system';
import type { InferenceSession } from 'onnxruntime-react-native';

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

// 모델을 여는 도중 앱이 통째로 꺼지면(네이티브 오류) JS에서 잡을 수 없어서,
// 여는 단계를 파일에 적어 두고 다음 실행 때 확인합니다.
const marker = () => new File(modelDir(), 'loading.txt');

/** 지난번 모델을 열다가 앱이 꺼졌다면 그 파일 이름을 돌려줍니다. */
export function crashedWhileLoading(): string | null {
  const m = marker();
  if (!m.exists) return null;
  try { return m.textSync() || '모델'; } catch { return '모델'; }
}

export function clearCrashMarker() {
  const m = marker();
  if (m.exists) m.delete();
}

export async function loadEngine(): Promise<VoiceEngine> {
  // 네이티브 모듈은 필요할 때 불러옵니다 (앱 시작이 이 모듈 때문에 멈추지 않도록)
  const { InferenceSession: Session, Tensor } = require('onnxruntime-react-native') as typeof import('onnxruntime-react-native');
  const dir = modelDir();
  const meta = JSON.parse(await new File(dir, 'voice.json').text()) as VoiceMeta;
  if (!meta.sr) throw new Error('voice.json 내용이 올바르지 않습니다.');
  const opts: InferenceSession.SessionOptions = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
  const open = async (name: string) => {
    const m = marker();
    if (m.exists) m.delete();
    m.create();
    m.write(name);
    return Session.create(toPath(new File(dir, name).uri), opts);
  };
  // 하나씩 열어서 메모리를 한꺼번에 쓰지 않게 하고, 어느 파일에서 문제인지 알 수 있게 합니다.
  const vec = await open('contentvec.onnx');
  const f0 = await open('swift.onnx');
  const voice = await open('voice.onnx');
  clearCrashMarker();
  return new VoiceEngine(Tensor, vec, f0, voice, meta);
}
