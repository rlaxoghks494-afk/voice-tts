// 내 목소리 모델 파일(Colab에서 만든 4개)을 앱 폴더로 가져오고 불러옵니다.
import { Directory, File, Paths } from 'expo-file-system';
import type { InferenceSession } from 'onnxruntime-react-native';

import { VoiceEngine, VoiceMeta } from './engine';
import { matchModelFile, MODEL_FILES } from './match';

export { MODEL_FILES };

/** 꼭 있어야 하는 파일 (voice.json은 없으면 기본값을 씁니다) */
// swift.onnx(음높이 분석)는 누구에게나 같은 파일이라 앱에 들어 있습니다 (MIT, swift-f0 0.3.0).
const REQUIRED = ['voice.onnx', 'contentvec.onnx'] as const;
const DEFAULT_META: VoiceMeta = { name: '내 목소리', sr: 40000 };

export const modelDir = () => new Directory(Paths.document, 'voice-model');

const toPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

/** 고른 파일들 중 이름이 맞는 4개를 앱 폴더에 복사합니다. 빠진 파일 이름을 돌려줍니다. */
export function importModelFiles(picked: { uri: string; name: string }[]): string[] {
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  for (const p of picked) {
    const name = matchModelFile(p.name);
    if (!name) continue;
    const dest = new File(dir, name);
    if (dest.exists) dest.delete();
    new File(p.uri).copy(dest);
  }
  return REQUIRED.filter((m) => !new File(dir, m).exists);
}

export function hasModel(): boolean {
  const dir = modelDir();
  return dir.exists && REQUIRED.every((m) => new File(dir, m).exists);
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
  const dir = modelDir();
  const mark = (stage: string) => {
    const m = marker();
    if (m.exists) m.delete();
    m.create();
    m.write(stage);
  };
  // 네이티브 모듈은 필요할 때 불러옵니다. 불러오다 꺼져도 알 수 있게 먼저 적어 둡니다.
  mark('onnxruntime 준비');
  const { InferenceSession: Session, Tensor } = require('onnxruntime-react-native') as typeof import('onnxruntime-react-native');
  let meta = DEFAULT_META;
  const json = new File(dir, 'voice.json');
  if (json.exists) {
    try {
      const m = JSON.parse(await json.text()) as VoiceMeta;
      if (m.sr) meta = { ...DEFAULT_META, ...m };
    } catch { /* 기본값 사용 */ }
  }
  const opts: InferenceSession.SessionOptions = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
  const swiftPath = async () => {
    const own = new File(dir, 'swift.onnx');
    if (own.exists) return own.uri;
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    const [a] = await Asset.loadAsync(require('../../assets/swift.onnx'));
    if (!a.localUri) throw new Error('앱에 들어 있는 음높이 모델을 찾지 못했어요.');
    return a.localUri;
  };
  const open = async (name: string, uri?: string) => {
    mark(name);
    return Session.create(toPath(uri ?? new File(dir, name).uri), opts);
  };
  // 하나씩 열어서 메모리를 한꺼번에 쓰지 않게 하고, 어느 파일에서 문제인지 알 수 있게 합니다.
  const vec = await open('contentvec.onnx');
  const f0 = await open('swift.onnx', await swiftPath());
  const voice = await open('voice.onnx');
  clearCrashMarker();
  return new VoiceEngine(Tensor, vec, f0, voice, meta);
}
