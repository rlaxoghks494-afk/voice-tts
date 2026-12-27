// 내 목소리 모델 파일(Colab에서 만든 4개)을 앱 폴더로 가져오고 불러옵니다.
import { Directory, File, Paths } from 'expo-file-system';

import { FCPE_HOP, SWIFT_HOP } from './dsp';
import { PitchReader, VoiceEngine, VoiceMeta } from './engine';
import { matchModelFile, MODEL_FILES } from './match';
import type { VoiceProfile } from './timbre';

export { MODEL_FILES };

/** 꼭 있어야 하는 파일 (voice.json은 없으면 기본값을 씁니다) */
// swift.onnx(음높이 분석)는 누구에게나 같은 파일이라 앱에 들어 있습니다 (MIT, swift-f0 0.3.0).
const REQUIRED = ['voice.onnx', 'contentvec.onnx'] as const;
const DEFAULT_META: VoiceMeta = { name: '내 목소리', sr: 40000 };

export const modelDir = () => new Directory(Paths.document, 'voice-model');

// 목소리 모델 여러 개: 모델마다 voice.onnx·voice.json·index.onnx를 models/<이름>/ 에 따로 둡니다.
// contentvec.onnx(말 분석, 약 380MB)는 어느 모델이나 같아서 voice-model/ 에 하나만 둡니다.
// 예전처럼 voice-model/ 바로 아래에 있는 모델은 '처음 넣은 모델'(id '')로 그대로 씁니다.
const modelsDir = () => new Directory(modelDir(), 'models');
const activeFile = () => new File(modelDir(), 'active.txt');
const VOICE_FILES = ['voice.onnx', 'voice.json', 'index.onnx', 'swift.onnx'] as const;

export type ModelEntry = { id: string; name: string };

function slotDir(id: string) { return id ? new Directory(modelsDir(), id) : modelDir(); }

function readName(dir: Directory, fallback: string): string {
  const f = new File(dir, 'voice.json');
  if (f.exists) {
    try { const m = JSON.parse(f.textSync()) as { name?: string }; if (m.name) return m.name; } catch { /* 이름 없음 */ }
  }
  return fallback;
}

/** 들어 있는 목소리 모델 목록 */
export function listModels(): ModelEntry[] {
  const out: ModelEntry[] = [];
  if (new File(modelDir(), 'voice.onnx').exists) out.push({ id: '', name: readName(modelDir(), '처음 넣은 모델') });
  const md = modelsDir();
  if (md.exists) {
    for (const d of md.list()) {
      if (d instanceof Directory && new File(d, 'voice.onnx').exists) out.push({ id: d.name, name: readName(d, d.name) });
    }
  }
  return out;
}

export function activeModelId(): string {
  const f = activeFile();
  let id = '';
  if (f.exists) { try { id = f.textSync().trim(); } catch { id = ''; } }
  const list = listModels();
  if (list.some((m) => m.id === id)) return id;
  return list[0]?.id ?? '';
}

export function setActiveModel(id: string) {
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const f = activeFile();
  f.create({ overwrite: true });
  f.write(id);
}

/** 모델 지우기 (contentvec와 내 목소리 등록은 그대로) */
export function deleteModel(id: string) {
  if (id) { const d = slotDir(id); if (d.exists) d.delete(); }
  else for (const n of VOICE_FILES) { const f = new File(modelDir(), n); if (f.exists) f.delete(); }
  setActiveModel(listModels()[0]?.id ?? '');
}

const voiceDir = () => slotDir(activeModelId());

const toPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

/** 고른 파일들 중 이름이 맞는 것을 앱 폴더에 복사합니다. 빠진 필수 파일 이름을 돌려줍니다.
 *  voice.onnx가 들어 있으면 새 모델로 따로 저장하고(예전 모델은 그대로 남음) 그 모델을 고릅니다.
 *  voice.onnx 없이 index.onnx 등만 고르면 지금 모델에 합칩니다. */
export async function importModelFiles(picked: { uri: string; name: string }[]): Promise<string[]> {
  const { copyFile } = require('../../modules/ort-lite') as typeof import('../../modules/ort-lite');
  const root = modelDir();
  if (!root.exists) root.create({ intermediates: true });
  const files = picked.map((p) => ({ ...p, as: matchModelFile(p.name) })).filter((p) => p.as);
  let target = voiceDir();
  let newId: string | null = null;
  if (files.some((p) => p.as === 'voice.onnx')) {
    const md = modelsDir();
    if (!md.exists) md.create({ intermediates: true });
    let n = listModels().length + 1;
    while (new Directory(md, `model${n}`).exists) n++;
    newId = `model${n}`;
    target = new Directory(md, newId);
    target.create({ intermediates: true });
  }
  try {
    for (const p of files) {
      const dest = p.as === 'contentvec.onnx' ? new File(root, p.as) : new File(target, p.as!);
      const bytes = await copyFile(p.uri, dest.uri);
      if (bytes <= 0) throw new Error(`${p.name} 파일이 비어 있어요. 드라이브에서 다시 받아 주세요.`);
    }
  } catch (e) {
    if (newId && target.exists) target.delete();
    throw e;
  }
  if (newId) setActiveModel(newId);
  return missingFiles();
}

/** 필수 파일 중 없거나 비어 있는 것 */
export function missingFiles(): string[] {
  const { fileSize } = require('../../modules/ort-lite') as typeof import('../../modules/ort-lite');
  const where = (m: string) => (m === 'contentvec.onnx' ? modelDir() : voiceDir());
  return REQUIRED.filter((m) => { const f = new File(where(m), m); return !f.exists || fileSize(f.uri) <= 0; });
}

export function hasModel(): boolean {
  const dir = modelDir();
  if (!dir.exists) return false;
  try {
    return missingFiles().length === 0;
  } catch {
    return REQUIRED.every((m) => new File(m === 'contentvec.onnx' ? dir : voiceDir(), m).exists);
  }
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

async function bundledSwift(): Promise<string> {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const [a] = await Asset.loadAsync(require('../../assets/swift.onnx'));
  if (!a.localUri) throw new Error('앱에 들어 있는 음높이 모델을 찾지 못했어요.');
  return a.localUri;
}

/** 앱에 들어 있는 FCPE 음높이 모델 (torchfcpe, MIT). 빌드 때 넣습니다. */
async function bundledFcpe(): Promise<string> {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const [a] = await Asset.loadAsync(require('../../assets/fcpe.onnx'));
  if (!a.localUri) throw new Error('앱에 들어 있는 FCPE 음높이 모델을 찾지 못했어요.');
  return a.localUri;
}

let pitchKind: 'swift' | 'fcpe' = 'swift';
/** 음높이 읽기 모델 고르기. 다음에 모델을 열 때부터 적용 */
export function setPitchModel(kind: 'swift' | 'fcpe') { pitchKind = kind; }

const ort = () => require('../../modules/ort-lite') as typeof import('../../modules/ort-lite');
/** 빠른 계산(XNNPACK) 켜기/끄기. 다음에 모델을 열 때부터 적용 */
export function setFastCompute(on: boolean) { ort().setFastCompute(on); }

export async function withPitchReader<T>(engine: VoiceEngine | null, analyze: (reader: PitchReader) => Promise<T>): Promise<T> {
  if (engine) return analyze(engine);
  const { Session, Tensor } = ort();
  const session = await Session.create(toPath(await bundledSwift()), 2);
  try {
    return await analyze(new PitchReader(Tensor, session));
  } finally {
    session.close();
  }
}

export async function loadEngine(): Promise<VoiceEngine> {
  const dir = voiceDir();
  const root = modelDir();
  // 어느 단계에서 꺼졌는지 남기는 기록일 뿐이라, 기록이 실패해도 모델은 엽니다
  // (가상 폰에서 파일 만들기가 가끔 거절돼 모델 열기 전체가 실패한 적이 있음)
  const mark = (stage: string) => {
    try {
      const m = marker();
      m.create({ overwrite: true });
      m.write(stage);
    } catch { /* 기록 실패는 무시 */ }
  };
  // 네이티브 모듈은 필요할 때 불러옵니다. 불러오다 꺼져도 알 수 있게 먼저 적어 둡니다.
  mark('모델 계산 모듈 준비');
  const { Session, Tensor, fileSize } = ort();
  let meta = DEFAULT_META;
  const json = new File(dir, 'voice.json');
  if (json.exists) {
    try {
      const m = JSON.parse(await json.text()) as VoiceMeta;
      if (m.sr) meta = { ...DEFAULT_META, ...m };
    } catch { /* 기본값 사용 */ }
  }
  const open = async (name: string, uri?: string) => {
    mark(name);
    return Session.create(toPath(uri ?? new File(dir, name).uri));
  };
  // 하나씩 열어서 메모리를 한꺼번에 쓰지 않게 하고, 어느 파일에서 문제인지 알 수 있게 합니다.
  const vec = await open('contentvec.onnx', new File(root, 'contentvec.onnx').uri);
  const ownSwift = new File(dir, 'swift.onnx');
  let f0: Awaited<ReturnType<typeof open>> | null = null;
  let f0Hop = SWIFT_HOP;
  if (pitchKind === 'fcpe') {
    try {
      f0 = await open('fcpe.onnx', await bundledFcpe());
      f0Hop = FCPE_HOP;
    } catch (e) { console.log(`ENGINE fcpe unavailable ${(e as Error)?.message ?? e}`); }
  }
  f0 ??= await open('swift.onnx', ownSwift.exists ? ownSwift.uri : await bundledSwift());
  const voice = await open('voice.onnx');
  console.log(`ENGINE fast=${ort().lastFast()} pitch=${f0Hop === FCPE_HOP ? 'fcpe' : 'swift'}`);
  // index.onnx는 없어도 됩니다 (있으면 더 닮게)
  const idxFile = new File(dir, 'index.onnx');
  const index = idxFile.exists && fileSize(idxFile.uri) > 0 ? await open('index.onnx') : null;
  clearCrashMarker();
  return new VoiceEngine(Tensor, vec, f0, voice, meta, index, f0Hop);
}

/** 내 목소리 특징(평소 높이, 억양 폭, 평균 음색). 녹음하기로 녹음할 때마다 재서 쌓아 둡니다. */
export function loadProfile(): VoiceProfile | null {
  const f = new File(modelDir(), 'my_profile.json');
  if (!f.exists) return null;
  try { const p = JSON.parse(f.textSync()) as VoiceProfile; return p.mu ? p : null; } catch { return null; }
}

export function saveProfile(p: VoiceProfile) {
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const f = new File(dir, 'my_profile.json');
  // 쓰기가 끝나기 전에 기존 프로필을 비우지 않습니다.
  const tmp = new File(dir, 'my_profile.tmp');
  tmp.create({ overwrite: true });
  tmp.write(JSON.stringify(p));
  tmp.move(f, { overwrite: true });
}
