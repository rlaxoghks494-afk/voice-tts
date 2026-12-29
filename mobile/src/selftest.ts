// 자동 테스트(가상 폰)용: EXPO_PUBLIC_SELFTEST=1 로 빌드하면 테스트 모델을 깔고
// 평소처럼 앱이 모델을 열게 한 뒤, 변환까지 한 번 돌려서 결과를 기록(logcat)에 남깁니다.
import { File, Paths } from 'expo-file-system';

import { load16k } from './voice/load';
import { encodeWav } from './voice/wav';

import type { VoiceEngine } from './voice/engine';
import { modelDir } from './voice/model';
import { convertToFile, measureProfile, rms } from './voice/pipeline';
import { warmCall } from './voice/callPipe';
import { DEFAULT_TONE } from './voice/timbre';

export const SELFTEST = process.env.EXPO_PUBLIC_SELFTEST === '1';

export async function installSelftestModels() {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const dir = modelDir();
  if (!dir.exists) dir.create({ intermediates: true });
  const mods: Record<string, number> = {
    'voice.onnx': require('../test/fixtures/voice.onnx'),
    'contentvec.onnx': require('../test/fixtures/contentvec.onnx'),
    'index.onnx': require('../test/fixtures/index.onnx'),
  };
  for (const [name, mod] of Object.entries(mods)) {
    const [a] = await Asset.loadAsync(mod);
    const dest = new File(dir, name);
    const { copyFile, fileSize } = require('../modules/ort-lite') as typeof import('../modules/ort-lite');
    const n = await copyFile(a.localUri!, dest.uri);
    console.log(`SELFTEST installed ${name} ${fileSize(a.localUri!)} bytes -> copied ${n}, now ${fileSize(dest.uri)} bytes`);
  }
}

/** 사람 목소리처럼 배음이 있는 200Hz 소리 (SWIFT는 순수한 사인파는 목소리로 안 봅니다) */
function voiceLike(n: number, hz = 200): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let k = 1; k <= 14; k++) v += Math.sin((2 * Math.PI * hz * k * i) / 16000) / k;
    x[i] = 0.15 * v;
  }
  return x;
}

function pitchStats(f0: Float32Array) {
  const v = [...f0].filter((a) => a > 0).sort((a, b) => a - b);
  return { voiced: v.length / Math.max(1, f0.length), median: v.length ? v[v.length >> 1] : 0 };
}

const fail = (msg: string) => { throw new Error(msg); };

export async function runSelftest(engine: VoiceEngine, refresh: () => void = () => {}, setDark: (d: boolean) => void = () => {}) {
  try {
    // 앱과 똑같이: 파일로 저장 → load16k로 읽기 → convertToFile (TTS·파일 변환 버튼과 같은 함수)
    const wav = new File(Paths.cache, 'selftest.wav');
    wav.create({ overwrite: true });
    wav.write(encodeWav(voiceLike(16000 * 3), 16000));
    const x = await load16k(wav.uri);
    const x2 = await load16k(wav.uri.replace(/^file:\/\//, ''));
    console.log(`SELFTEST decoded ${x.length} / ${x2.length} samples`);

    const p = pitchStats(await engine.pitch(x, 300));
    console.log(`SELFTEST pitch voiced ${(p.voiced * 100).toFixed(0)}% median ${p.median.toFixed(1)} Hz`);
    if (p.voiced < 0.8 || Math.abs(p.median - 200) > 20) fail(`pitch wrong: voiced ${p.voiced}, median ${p.median}`);

    if (!engine.hasIndex) fail('index.onnx was not opened');
    const t0 = Date.now();
    const r = await convertToFile(engine, x, 0, 'selftest', () => {}, 0.75);
    // 테스트용 목소리 모델은 음높이/1000을 소리로 내보냅니다: 200Hz면 약 0.2
    console.log(`SELFTEST convert ${r.samples} samples in ${Date.now() - t0} ms, rms ${r.rms.toFixed(3)}`);
    if (Math.abs(r.rms - 0.2) > 0.05) fail(`convert output wrong: rms ${r.rms}`);
    // 가상 폰에서 방금 쓴 파일을 바로 읽으면 가끔 '읽을 수 없는 형식'이 나와서 (파일 쓰기가 늦게 끝남) 몇 번 다시 읽습니다
    let back: Float32Array | null = null;
    for (let i = 0; i < 4 && !back; i++) {
      try { back = await load16k(r.uri); }
      catch (e) { if (i === 3) throw e; console.log(`SELFTEST reload retry ${i + 1}`); await new Promise((ok) => setTimeout(ok, 500)); }
    }
    if (!back) throw new Error('saved result could not be read');
    console.log(`SELFTEST saved file reloads: ${back.length} samples, rms ${rms(back).toFixed(3)}`);
    if (rms(back) < 0.05) fail('saved result is silent');

    // 폰 TTS → 같은 변환 (TTS 버튼과 같은 길)
    const { synthesizeToFile } = require('../modules/phone-tts') as typeof import('../modules/phone-tts');
    const tts = await synthesizeToFile('안녕하세요. 오늘 날씨가 정말 좋네요.', { language: 'ko-KR' });
    const tx = await load16k(tts);
    const tp = pitchStats(await engine.pitch(tx, Math.floor(tx.length / 160)));
    console.log(`SELFTEST tts ${tx.length} samples, rms ${rms(tx).toFixed(3)}, voiced ${(tp.voiced * 100).toFixed(0)}% median ${tp.median.toFixed(0)} Hz`);
    if (tp.voiced < 0.2 || tp.median < 70 || tp.median > 500) fail('tts pitch wrong');
    const tr = await convertToFile(engine, tx, 0, 'selftest-tts', () => {}, 0.75);
    console.log(`SELFTEST tts convert rms ${tr.rms.toFixed(3)}`);
    if (tr.rms < 0.01) fail('tts convert silent');
    // 내 목소리 특징(200Hz 목소리로 잼)에 맞추면, TTS도 200Hz 근처로 나와야 합니다 (테스트 모델은 음높이/1000을 소리로 냄)
    const prof = await measureProfile(engine, x, null);
    console.log(`SELFTEST profile ${prof ? `${prof.pitchHz} Hz sd ${prof.sd.toFixed(3)} bands ${prof.bands.length}` : 'none'}`);
    if (!prof || Math.abs(prof.pitchHz - 200) > 20) fail('profile wrong');
    const tm = await convertToFile(engine, tx, 0, 'selftest-tts-matched', () => {}, 0.75, prof);
    console.log(`SELFTEST tts matched rms ${tm.rms.toFixed(3)} (expect ~0.2 x voiced share)`);
    if (tm.rms < 0.01) fail('tts matched silent');
    // 통화 팝업을 켤 때 도는 미리 돌리기 (실제 통화와 같은 0.75초·0.5초 길이, 폰 잡음 제거 설정 포함)
    const tw = Date.now();
    await warmCall(engine, { engine, profile: prof, tone: { ...DEFAULT_TONE, steady: true }, indexRate: 1, semitones: 0, ambientGate: true, chunk: 75 });
    console.log(`SELFTEST warmCall ok in ${Date.now() - tw} ms`);
    await pthSelftest();
    console.log('SELFTEST OK all');
    // 모델 줄 화면 확인용: 모델 1개일 때, 8개일 때 (가상 폰이 화면을 찍음). 8개는 빈 자리만 만들어 목록에만 보이게
    refresh();
    await new Promise((r) => setTimeout(r, 1500));
    console.log('SELFTEST SHOT1');
    await new Promise((r) => setTimeout(r, 4000));
    const model = require('./voice/model') as typeof import('./voice/model');
    const names = ['엄마', '친구 목소리', '아주아주 긴 이름의 모델', '노래용', '낮은 목소리', '테스트', 'Session'];
    const root = new (require('expo-file-system').Directory)(model.modelDir(), 'models');
    if (!root.exists) root.create({ intermediates: true });
    names.forEach((n, i) => {
      const d = new (require('expo-file-system').Directory)(root, `shot${i}`);
      if (!d.exists) d.create();
      new File(d, 'voice.onnx').create({ overwrite: true });
      const j = new File(d, 'voice.json'); j.create({ overwrite: true }); j.write(JSON.stringify({ name: n, sr: 40000 }));
    });
    refresh();
    await new Promise((r) => setTimeout(r, 1500));
    console.log('SELFTEST SHOT8');
    await new Promise((r) => setTimeout(r, 25000)); // 그동안 가상 폰이 밝은 화면을 위에서 아래로 찍음
    setDark(true); // 다크 모드 화면 확인용
    await new Promise((r) => setTimeout(r, 1500));
    console.log('SELFTEST SHOTD');
  } catch (e: any) {
    console.log(`SELFTEST FAIL ${e?.message ?? e}`);
  }
}

/** .pth 바로 넣기: 시험용 RVC v2 .pth(40k) → 새 모델로 넣고, 그 voice.onnx(틀 + 숫자 파일)를 열어 한 번 계산 */
async function pthSelftest() {
  const { Asset } = require('expo-asset') as typeof import('expo-asset');
  const model = require('./voice/model') as typeof import('./voice/model');
  const { Session } = require('../modules/ort-lite') as typeof import('../modules/ort-lite');
  const before = model.activeModelId();
  const [a] = await Asset.loadAsync(require('../test/fixtures/test.pth'));
  const t0 = Date.now();
  await model.importModelFiles([{ uri: a.localUri!, name: 'test.pth' }]);
  const id = model.activeModelId();
  const entry = model.listModels().find((m) => m.id === id);
  console.log(`SELFTEST pth imported as ${id} "${entry?.name}" in ${Date.now() - t0} ms`);
  if (!id || id === before) throw new Error('pth import did not add a model');
  const dir = new (require('expo-file-system').Directory)(model.modelDir(), 'models', id);
  const path = decodeURIComponent(new File(dir, 'voice.onnx').uri.replace(/^file:\/\//, ''));
  // 앱과 똑같이: 빠른 계산이 켜져 있어도 .pth 모델의 목소리 부분은 기본 계산으로 엽니다
  // (XNNPACK으로 열면 ONNX Runtime 안에서 꺼짐: 12-27 가상 폰 기록)
  console.log('SELFTEST pth open (fast on, voice noFast)');
  const voice = await Session.create(path, 0, true);
  console.log(`SELFTEST pth opened fast=${require('../modules/ort-lite').lastFast()}`);
  await runPthVoice(voice);
  voice.close();
  model.deleteModel(id);
  model.setActiveModel(before);
}

async function runPthVoice(voice: import('../modules/ort-lite').Session) {
  const { Tensor } = require('../modules/ort-lite') as typeof import('../modules/ort-lite');
  const T = 60;
  const phone = new Float32Array(T * 768);
  for (let i = 0; i < phone.length; i++) phone[i] = Math.sin(i * 0.37) * 0.5;
  const out = await voice.run({
    phone: new Tensor('float32', phone, [1, T, 768]),
    phone_lengths: new Tensor('int64', BigInt64Array.from([BigInt(T)]), [1]),
    sid: new Tensor('int64', BigInt64Array.from([0n]), [1]),
    rate: new Tensor('float32', new Float32Array([1]), [1]),
    pitch: new Tensor('int64', BigInt64Array.from({ length: T }, () => 100n), [1, T]),
    nsff0: new Tensor('float32', new Float32Array(T).fill(220), [1, T]),
  });
  const audio = out.audio.data;
  let ok = audio.length > 0;
  for (const v of audio) if (!Number.isFinite(v)) { ok = false; break; }
  console.log(`SELFTEST pth voice ran: ${audio.length} samples (expect ${T * 400}), rms ${rms(audio).toFixed(4)}`);
  if (!ok || audio.length !== T * 400) throw new Error('pth model output wrong');
}
