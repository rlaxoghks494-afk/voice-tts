// 내 목소리 모델 파일(Colab에서 만든 4개)을 앱 폴더로 가져오고 불러옵니다.
import { Directory, File, FileMode, Paths } from 'expo-file-system';
import { encodeWav } from './wav';
import { decodeMine, encodeMine, kmeans, MINE_K, type MineFeats } from './mine';

import { FCPE_HOP, SWIFT_HOP } from './dsp';
import { PitchReader, VoiceEngine, VoiceMeta } from './engine';
import { matchModelFile, MODEL_FILES } from './match';
import { Standby } from './standby';
import { setEqNative, type VoiceProfile } from './timbre';
import { callLog, setPerfHint } from './callLog';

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
const VOICE_FILES = ['voice.onnx', 'voice.weights', 'voice.json', 'index.onnx', 'swift.onnx', 'display.json', 'my_profile.json', 'my_reg.wav', 'my_feats.bin'] as const;

/** name: 보여 줄 이름(바꾼 이름, 없으면 원래 이름), original: 모델 파일의 원래 이름, photo: 프로필 사진 주소 */
export type ModelEntry = { id: string; name: string; original: string; photo?: string };

function slotDir(id: string) { return id ? new Directory(modelsDir(), id) : modelDir(); }

function readName(dir: Directory, fallback: string): string {
  const f = new File(dir, 'voice.json');
  if (f.exists) {
    try { const m = JSON.parse(f.textSync()) as { name?: string }; if (m.name) return m.name; } catch { /* 이름 없음 */ }
  }
  return fallback;
}

/** 보여 줄 이름·사진 (모델 파일과 목소리 등록은 건드리지 않음) */
type Display = { name?: string; photo?: string };
function readDisplay(dir: Directory): Display {
  const f = new File(dir, 'display.json');
  if (!f.exists) return {};
  try { return JSON.parse(f.textSync()) as Display; } catch { return {}; }
}
function writeDisplay(dir: Directory, d: Display) {
  const f = new File(dir, 'display.json');
  f.create({ overwrite: true });
  f.write(JSON.stringify(d));
}
function entry(id: string, dir: Directory, fallback: string): ModelEntry {
  const original = readName(dir, fallback);
  const d = readDisplay(dir);
  const photo = d.photo && new File(dir, d.photo).exists ? new File(dir, d.photo).uri : undefined;
  return { id, name: d.name?.trim() || original, original, photo };
}

/** 들어 있는 목소리 모델 목록 */
export function listModels(): ModelEntry[] {
  const out: ModelEntry[] = [];
  if (new File(modelDir(), 'voice.onnx').exists) out.push(entry('', modelDir(), '처음 넣은 모델'));
  const md = modelsDir();
  if (md.exists) {
    for (const d of md.list()) {
      if (d instanceof Directory && new File(d, 'voice.onnx').exists) out.push(entry(d.name, d, d.name));
    }
  }
  return out;
}

/** 보여 줄 이름 바꾸기. 빈 이름이면 원래 이름으로 */
export function setModelName(id: string, name: string) {
  const dir = slotDir(id);
  writeDisplay(dir, { ...readDisplay(dir), name: name.trim() || undefined });
}

/** 프로필 사진 넣기: 앱 폴더에 복사해 둠 (원본을 지워도 남음). 예전 사진은 지움 */
export function setModelPhoto(id: string, uri: string) {
  const dir = slotDir(id);
  const d = readDisplay(dir);
  const name = `photo-${Date.now()}.img`; // 이름을 바꿔야 화면이 새 사진을 다시 읽음
  new File(uri).copySync(new File(dir, name));
  if (d.photo) { const old = new File(dir, d.photo); if (old.exists) old.delete(); }
  writeDisplay(dir, { ...d, photo: name });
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
  else {
    const photo = readDisplay(modelDir()).photo;
    if (photo) { const f = new File(modelDir(), photo); if (f.exists) f.delete(); }
    for (const n of VOICE_FILES) { const f = new File(modelDir(), n); if (f.exists) f.delete(); }
  }
  setActiveModel(listModels()[0]?.id ?? '');
  void ort().cleanSaved(); // 정리해 저장한 것도 같이 지움
}

const voiceDir = () => slotDir(activeModelId());

/** 녹음 파일로 한 내 목소리 등록(높이·억양 폭·음색, 말소리 조각, 보관한 녹음)은 모델마다 따로 (12-29 하린님).
 *  예전에는 하나를 같이 썼어요: 업데이트 뒤 처음 한 번, 그 등록은 그때 고른 모델에만 옮기고 다른 모델은 '등록 전'으로.
 *  옮길 곳에 다 복사한 다음에만 원래 자리에서 지웁니다 */
const REG_FILES = ['my_profile.json', 'my_reg.wav', 'my_feats.bin'];
function regDir(): Directory {
  splitRegistration();
  return voiceDir();
}
function splitRegistration() {
  const root = modelDir();
  const done = new File(root, 'reg_per_model.done');
  if (!root.exists || done.exists) return;
  try {
    const id = activeModelId();
    if (id) { // 처음 넣은 모델이면 원래 자리가 그 모델 자리라 그대로
      const d = slotDir(id);
      for (const n of REG_FILES) {
        const from = new File(root, n), to = new File(d, n);
        if (from.exists && !to.exists) from.copySync(to);
      }
      for (const n of REG_FILES) {
        const from = new File(root, n), to = new File(d, n);
        if (from.exists && to.exists && to.size === from.size) from.delete();
      }
    }
    done.create({ overwrite: true });
  } catch { /* 다음에 다시 */ }
}

const toPath = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

/** 고른 파일들 중 이름이 맞는 것을 앱 폴더에 복사합니다. 빠진 필수 파일 이름을 돌려줍니다.
 *  voice.onnx가 들어 있으면 새 모델로 따로 저장하고(예전 모델은 그대로 남음) 그 모델을 고릅니다.
 *  voice.onnx 없이 index.onnx 등만 고르면 지금 모델에 합칩니다. */
export async function importModelFiles(picked: { uri: string; name: string }[], onStatus: (s: string) => void = () => {}): Promise<string[]> {
  const { copyFile } = require('../../modules/ort-lite') as typeof import('../../modules/ort-lite');
  const root = modelDir();
  if (!root.exists) root.create({ intermediates: true });
  // .pth (RVC v2)는 앱 안에서 폰용으로 바꿔 새 모델로 넣습니다
  for (const p of picked.filter((x) => /\.pth$/i.test(x.name))) await importPth(p, onStatus);
  picked = picked.filter((x) => !/\.pth$/i.test(x.name));
  if (!picked.length) return missingFiles();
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

/** 앱에 들어 있는 RVC v2 계산 틀 (가중치 없음). 32k·40k·48k */
async function rvcTemplate(sr: number): Promise<{ onnx: string; manifest: import('./pth').Manifest }> {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const all: Record<number, [number, unknown]> = {
    32000: [require('../../assets/rvc/rvc_v2_32k.onnx'), require('../../assets/rvc/rvc_v2_32k.json')],
    40000: [require('../../assets/rvc/rvc_v2_40k.onnx'), require('../../assets/rvc/rvc_v2_40k.json')],
    48000: [require('../../assets/rvc/rvc_v2_48k.onnx'), require('../../assets/rvc/rvc_v2_48k.json')],
  };
  const t = all[sr];
  if (!t) throw new Error(`${sr ? `${sr / 1000}kHz` : '알 수 없는 속도'} 모델은 지원하지 않아요 (32k·40k·48k만).`);
  const [a] = await Asset.loadAsync(t[0]);
  if (!a.localUri) throw new Error('앱에 들어 있는 계산 틀을 찾지 못했어요.');
  return { onnx: a.localUri, manifest: t[1] as import('./pth').Manifest };
}

/** RVC v2 .pth → 새 모델 (voice.onnx = 계산 틀, voice.weights = .pth에서 꺼낸 숫자) */
async function importPth(p: { uri: string; name: string }, onStatus: (s: string) => void) {
  const { copyFile } = require('../../modules/ort-lite') as typeof import('../../modules/ort-lite');
  const { checkCompatible, pthInfo, readPth, writeWeights } = require('./pth') as typeof import('./pth');
  onStatus('.pth 읽는 중…');
  const tmp = new File(Paths.cache, 'import.pth');
  await copyFile(p.uri, tmp.uri);
  let model: ReturnType<typeof readPth>;
  try {
    model = readPth(await tmp.bytes());
  } finally {
    if (tmp.exists) tmp.delete();
  }
  const info = pthInfo(model, p.name);
  const { onnx, manifest } = await rvcTemplate(info.sr);
  checkCompatible(model, manifest);
  const md = modelsDir();
  if (!md.exists) md.create({ intermediates: true });
  let n = listModels().length + 1;
  while (new Directory(md, `model${n}`).exists) n++;
  const id = `model${n}`;
  const dir = new Directory(md, id);
  dir.create({ intermediates: true });
  try {
    onStatus('폰용으로 바꾸는 중…');
    await copyFile(onnx, new File(dir, 'voice.onnx').uri);
    const wf = new File(dir, manifest.weights);
    wf.create({ overwrite: true });
    const h = wf.open(FileMode.WriteOnly);
    try { await writeWeights(model, manifest, (b) => h.writeBytes(b)); } finally { h.close(); }
    const meta = new File(dir, 'voice.json');
    meta.create({ overwrite: true });
    meta.write(JSON.stringify({ name: info.name, sr: info.sr, version: 'v2', from: 'pth', format: 1 }));
  } catch (e) {
    if (dir.exists) dir.delete();
    throw e;
  }
  setActiveModel(id);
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
export function setComputeCores(n: number) { ort().setComputeCores(n); }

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
  const { Session, Tensor, fileSize, eqNative, perfHint, cleanSaved, lastSaved } = ort();
  setEqNative(eqNative);
  setPerfHint(perfHint);
  let meta = DEFAULT_META;
  const json = new File(dir, 'voice.json');
  if (json.exists) {
    try {
      const m = JSON.parse(await json.text()) as VoiceMeta;
      if (m.sr) meta = { ...DEFAULT_META, ...m };
    } catch { /* 기본값 사용 */ }
  }
  await cleanSaved(); // 지운 모델의 저장본
  // lane: 줄이 다른 모델은 동시에 계산할 수 있음. 음높이는 말 분석(코어 6개)과 겹쳐 돌므로 남는 코어 2개만 씀
  const open = async (name: string, uri?: string, noFast = false, keep = false, lane = 0) => {
    mark(name);
    const t0 = Date.now();
    const s = await Session.create(toPath(uri ?? new File(dir, name).uri), lane === 1 ? 2 : 0, noFast, keep, lane);
    if (keep) callLog(`M ${name} ${lastSaved()} ms=${Date.now() - t0}`); // 저장본으로 열렸는지 앱 기록으로 확인
    return s;
  };
  // 하나씩 열어서 메모리를 한꺼번에 쓰지 않게 하고, 어느 파일에서 문제인지 알 수 있게 합니다.
  const vec = await open('contentvec.onnx', new File(root, 'contentvec.onnx').uri, false, true);
  const ownSwift = new File(dir, 'swift.onnx');
  let f0: Awaited<ReturnType<typeof open>> | null = null;
  let f0Hop = SWIFT_HOP, f0Path = '';
  if (pitchKind === 'fcpe') {
    try {
      const uri = await bundledFcpe();
      f0 = await open('fcpe.onnx', uri, false, true, 1);
      f0Path = toPath(uri);
      f0Hop = FCPE_HOP;
    } catch (e) { console.log(`ENGINE fcpe unavailable ${(e as Error)?.message ?? e}`); }
  }
  if (!f0) {
    const uri = ownSwift.exists ? ownSwift.uri : await bundledSwift();
    f0 = await open('swift.onnx', uri, false, false, 1);
    f0Path = toPath(uri);
  }
  // .pth에서 만든 모델(가중치를 voice.weights에 따로 둔 것)은 빠른 계산(XNNPACK)으로 열면 앱이 꺼져서,
  // 목소리 모델만 기본 계산으로 엽니다. 나머지(말 분석·음높이)는 그대로 빠른 계산.
  const noFast = (meta as { from?: string }).from === 'pth';
  const voice = await open('voice.onnx', undefined, noFast, true, 2);
  console.log(`ENGINE fast=${ort().lastFast()} pitch=${f0Hop === FCPE_HOP ? 'fcpe' : 'swift'}`);
  // index.onnx는 없어도 됩니다 (있으면 더 닮게)
  const idxFile = new File(dir, 'index.onnx');
  const index = idxFile.exists && fileSize(idxFile.uri) > 0 ? await open('index.onnx', undefined, false, true) : null;
  clearCrashMarker();
  // 다시 열 때도 같은 파일·같은 방식으로 (GPU·NPU가 맡는 동안이나 앱을 안 쓰는 동안 닫아 두었다가 필요할 때 엶)
  const vecPath = toPath(new File(root, 'contentvec.onnx').uri), voicePath = toPath(new File(dir, 'voice.onnx').uri);
  const again = (name: string, path: string, slow: boolean, lane: number, keep = true) => async () => {
    const t0 = Date.now();
    const s = await Session.create(path, lane === 1 ? 2 : 0, slow, keep, lane);
    callLog(`M ${name} reopen ${keep ? lastSaved() : ''} ms=${Date.now() - t0}`);
    return s;
  };
  const engine = new VoiceEngine(Tensor, new Standby(vec, again('contentvec.onnx', vecPath, false, 0)), new Standby(f0, again('pitch', f0Path, false, 1, f0Hop === FCPE_HOP)), new Standby(voice, again('voice.onnx', voicePath, noFast, 2)), meta,
    index && new Standby(index, again('index.onnx', toPath(idxFile.uri), false, 0)), f0Hop);
  engine.setMine(await loadMine());
  return engine;
}

// GPU·NPU를 켜는 도중 앱이 통째로 꺼지면 이 파일이 남습니다. 켤 때마다 꺼지는 일이 되풀이되지 않게,
// 오류로 꺼졌으면 앱을 1번 CPU로만 켠 뒤 저절로 다시 켜 봅니다. 또 꺼지면 3번, 그다음부터는 7번 쉽니다. 앱을 새 버전으로 바꾸면 바로 다시 켜 봄.
type ComputeNote = { on: 'starting' | 'crashed'; crashes: number; rest: number; build: string };
const computeFile = () => new File(modelDir(), 'compute.txt');
const build = () => process.env.EXPO_PUBLIC_BUILD ?? 'dev';
const readCompute = (): ComputeNote | null => { const f = computeFile(); if (!f.exists) return null; try { return JSON.parse(f.textSync()); } catch { return null; } };
const writeCompute = (n: ComputeNote | null) => { const f = computeFile(); if (n) { f.create({ overwrite: true }); f.write(JSON.stringify(n)); } else if (f.exists) f.delete(); };
let resting = '';
/** 켜기 직전에 부름. 켜도 되면 '' (켜는 중이라고 적어 둠), 이번에는 쉬어야 하면 그 이유 */
export function beginCompute(lastExit: () => string | undefined = lastExitReason): string {
  if (resting) return resting; // 이번에 앱을 켠 동안은 그대로 (모델을 바꿔도)
  let n = readCompute();
  if (n && n.build !== build()) n = null;
  // 켜는 도중 직접 닫았거나 업데이트로 꺼진 것은 오류로 치지 않음
  if (n?.on === 'starting' && lastExit() !== '') { const crashes = n.crashes + 1; n = { on: 'crashed', crashes, rest: Math.min(7, 2 ** crashes - 1), build: build() }; }
  if (n?.on === 'crashed' && n.rest > 0) {
    writeCompute({ ...n, rest: n.rest - 1 });
    return (resting = `crashed ${n.crashes} times while starting, retry after ${n.rest} app starts`);
  }
  writeCompute({ on: 'starting', crashes: n?.crashes ?? 0, rest: 0, build: build() });
  return '';
}
/** 켜졌거나 앱이 꺼지지 않고 오류만 났음 */
export function endCompute() { writeCompute(null); }
/** 안드로이드가 적어 둔 지난번 꺼진 이유. 오류가 아니면 '', 알 수 없으면 undefined */
function lastExitReason(): string | undefined {
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core') as typeof import('expo-modules-core');
    return requireOptionalNativeModule<{ lastExit(): { reason: string } | null }>('CallVoice')?.lastExit()?.reason;
  } catch { return undefined; }
}

// 음질 확인(quality.ts)을 이 버전, 이 목소리 모델로 통과한 결과. 하나라도 다르면 다시 확인함
const qualityFile = () => new File(modelDir(), 'quality.txt');
const qualityKey = () => `${build()} ${activeModelId()} ${new File(voiceDir(), 'voice.onnx').size}`;
export function checkedQuality(): string {
  try { const [key, text] = qualityFile().textSync().split('\n'); return key === qualityKey() ? text : ''; } catch { return ''; }
}
export function saveQuality(text: string) {
  try { const f = qualityFile(); f.create({ overwrite: true }); f.write(`${qualityKey()}\n${text}`); } catch { /* 다음에 한 번 더 확인할 뿐 */ }
}

/** ms 뒤에 끝남 (앱이 뒤에 있어도) */
export const after = (ms: number): Promise<void> => ort().after(ms);

/** 지금 고른 모델의 무거운 부분을 GPU·NPU로 엽니다 (src/voice/device.ts) */
export function openPart(stage: 'vec' | 'voice', device: 'gpu' | 'npu') {
  const file = stage === 'vec' ? new File(modelDir(), 'contentvec.onnx') : new File(voiceDir(), 'voice.onnx');
  return ort().Session.createPart(toPath(file.uri), stage, device);
}

/** 녹음 파일로 등록한 녹음을 보관합니다 (업데이트나 음높이 읽기가 바뀌면 자동으로 다시 재려고) */
export function saveRegistration(samples: Float32Array) {
  const dir = regDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const tmp = new File(dir, 'my_reg.tmp');
  tmp.create({ overwrite: true });
  tmp.writeSync(encodeWav(samples, 16000));
  tmp.moveSync(new File(dir, 'my_reg.wav'), { overwrite: true });
}

/** 지금 고른 모델의 등록(보관한 녹음, 높이·억양·음색, 말소리 조각)을 지웁니다. 폰에 있는 원래 녹음 파일과 다른 모델은 그대로 */
export function clearRegistration() {
  const d = regDir();
  for (const n of REG_FILES) { const f = new File(d, n); if (f.exists) f.delete(); }
}

/** 예전 등록의 말소리 조각 지우기 (새 녹음으로 등록이 끝난 뒤에만 부름: 예전 조각이 섞이지 않게) */
export function clearMine() {
  const f = new File(regDir(), 'my_feats.bin');
  if (f.exists) f.delete();
}

export function registrationUri(): string | null {
  const f = new File(regDir(), 'my_reg.wav');
  return f.exists ? f.uri : null;
}

/** 녹음 파일 등록 때 만든 내 말소리 조각 (지금 고른 모델 것) */
export async function loadMine(): Promise<MineFeats | null> {
  const f = new File(regDir(), 'my_feats.bin');
  if (!f.exists) return null;
  try { return decodeMine(await f.bytes()); } catch { return null; }
}

/** 녹음에서 말소리 조각을 뽑아 저장하고 엔진에 바로 씁니다. 말소리가 너무 적으면(5초 미만) 저장하지 않음 */
export async function saveMineFrom(engine: VoiceEngine, samples: Float32Array): Promise<boolean> {
  const { data, n, c } = await engine.speechFeatures(samples);
  if (n < 250) return false;
  // 폰에서 몇 초 안에 끝나게 최대 2500프레임(50초어치)만 고르게 골라 묶습니다
  const use = Math.min(n, 2500);
  const pick = new Float32Array(use * c);
  for (let i = 0; i < use; i++) { const j = Math.floor((i * n) / use); pick.set(data.subarray(j * c, j * c + c), i * c); }
  const centers = kmeans(pick, use, c, MINE_K, 6);
  const m: MineFeats = { k: centers.length / c, c, centers };
  // 학습에 쓴 녹음과 같은 파일이면 index에 이미 있는 말소리라 평소엔 섞지 않습니다 (발음이 뭉개지지 않게).
  // 이때도 통화가 밀릴 때 무거운 index 대신 쓰는 가벼운 조각으로는 남겨 둡니다
  const sim = await engine.indexSimilarity(m).catch(() => null);
  m.same = sim !== null && sim > 0.93;
  console.log(`MINE ${m.k} groups, index similarity ${sim?.toFixed(3) ?? 'none'} same=${m.same}`);
  const dir = regDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const tmp = new File(dir, 'my_feats.tmp');
  tmp.create({ overwrite: true });
  tmp.writeSync(encodeMine(m));
  tmp.moveSync(new File(dir, 'my_feats.bin'), { overwrite: true });
  engine.setMine(m);
  return true;
}

/** 내 목소리 특징(평소 높이, 억양 폭, 평균 음색). 녹음하기로 녹음할 때마다 재서 쌓아 둡니다. */
export function loadProfile(): VoiceProfile | null {
  const f = new File(regDir(), 'my_profile.json');
  if (!f.exists) return null;
  try { const p = JSON.parse(f.textSync()) as VoiceProfile; return p.mu ? p : null; } catch { return null; }
}

export function saveProfile(p: VoiceProfile) {
  const dir = regDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const f = new File(dir, 'my_profile.json');
  // 쓰기가 끝나기 전에 기존 프로필을 비우지 않습니다. write·move는 기다리지 않는 함수라 연달아 저장하면 서로 엉켜
  // 등록이 사라질 수 있었음 → 끝날 때까지 기다리는 writeSync·moveSync로 (12-30 하린님)
  const tmp = new File(dir, 'my_profile.tmp');
  tmp.create({ overwrite: true });
  tmp.writeSync(JSON.stringify(p));
  tmp.moveSync(f, { overwrite: true });
}
