import { requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import { callLog, perfInfo } from './voice/callLog';
import { startDevices } from './voice/device';
import type { VoiceEngine } from './voice/engine';
import { load16k } from './voice/load';
import { after, beginCompute, checkedQuality, endCompute, openPart, registrationUri, saveQuality } from './voice/model';
import { Power } from './voice/power';
import { QualityCheck } from './voice/quality';

/** CPU로 바로 쓸 수 있게 두고, 뒤에서 NPU, GPU 순서로 켜서 바꿔 끼웁니다 (src/voice/device.ts).
 *  고르는 화면은 없고, 켜졌는지와 안 켜진 이유는 버전을 길게 눌러 보내는 기록에 'C'로 남습니다 (12-31 하린님) */
async function start(engine: VoiceEngine, alive: () => boolean) {
  const t0 = Date.now();
  try {
    const rest = beginCompute();
    if (rest) { callLog(`C stay cpu: ${rest}`); return; }
    callLog('C npu/gpu start'); // 도중에 앱이 꺼지면 여기까지 기록에 남게
    // 업데이트하거나 목소리 모델을 바꾼 뒤 처음 한 번만 CPU와 음질을 비교. 그 뒤에는 그때 결과를 기록에 다시 적음
    const before = checkedQuality();
    if (before) callLog(`C checked ${before}`);
    const quality = before ? null : new QualityCheck(engine, { log: callLog, speech: async () => { const uri = registrationUri(); return uri ? load16k(uri) : null; } });
    const r = await startDevices(engine, openPart, (stage, device, why, next) => callLog(`C ${stage} ${device} broken ${why} -> ${next}`), alive,
      () => callLog(`C npu/npu on ms=${Date.now() - t0}`), quality?.judge);
    if (r && !r.missing && quality?.complete) saveQuality(quality.lines.join(', '));
    if (r?.missing) callLog(`C voice ${r.missing.device} missing ${r.missing.why}`);
    if (r) callLog(`C npu/${r.voice} on ms=${Date.now() - t0} ${perfInfo()}`);
  } catch (e: any) {
    callLog(`C failed, stay cpu: ${e?.message ?? e}`);
  }
  try { endCompute(); } catch { /* 다음에 한 번 CPU로 시작할 뿐 */ }
}

// 앱 화면이 닫혀도(최근 앱에서 밀어 닫기) 통화 변환은 계속되므로, 모델을 올리고 내리는 일도 화면과 따로 둡니다.
const power = new Power({ start, after, log: (line) => callLog(`C ${line} ${perfInfo()}`) });
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  const front = (s?: string | null) => power.set({ front: s !== 'background' });
  AppState.addEventListener('change', front);
  type Calls = { state(): { inCall?: boolean }; addListener(name: 'callStatus', f: (s: { inCall?: boolean }) => void): unknown };
  const calls = requireOptionalNativeModule<Calls>('CallVoice');
  calls?.addListener('callStatus', (s) => power.set({ call: !!s.inCall }));
  power.set({ call: !!calls?.state().inCall });
  front(AppState.currentState);
}

/** working: 실시간 변환이나 글 읽기·녹음 등록을 하는 중 (앱이 뒤로 가도 모델을 내리지 않음) */
export function useCompute(engine: VoiceEngine | null, enabled: boolean, working: boolean) {
  useEffect(() => {
    if (!engine || !enabled || Platform.OS !== 'android') return;
    wire();
    power.attach(engine);
  }, [engine, enabled]);
  useEffect(() => {
    power.set({ work: working });
    return () => power.set({ work: false });
  }, [working]);
}
