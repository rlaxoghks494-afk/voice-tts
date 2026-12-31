import { useEffect } from 'react';
import { callLog, perfInfo } from './voice/callLog';
import { startDevices } from './voice/device';
import type { VoiceEngine } from './voice/engine';
import { beginCompute, endCompute, openPart } from './voice/model';

/** 모델이 열리면(앱을 켰을 때, 모델을 바꿨을 때) CPU로 바로 쓸 수 있게 두고, 뒤에서 NPU + GPU를 켜서 바꿔 끼웁니다 (src/voice/device.ts).
 *  고르는 화면은 없고, 켜졌는지와 안 켜진 이유는 버전을 길게 눌러 보내는 기록에 'C'로 남습니다 (12-31 하린님) */
export function useCompute(engine: VoiceEngine | null, enabled: boolean) {
  useEffect(() => {
    if (!engine || !enabled) return;
    let alive = true;
    void (async () => {
      const t0 = Date.now();
      try {
        const rest = beginCompute();
        if (rest) { callLog(`C stay cpu: ${rest}`); return; }
        callLog('C npu/gpu start'); // 도중에 앱이 꺼지면 여기까지 기록에 남게
        const r = await startDevices(engine, openPart, (stage, device, why, next) => callLog(`C ${stage} ${device} broken ${why} -> ${next}`), () => alive);
        if (r?.missing) callLog(`C voice ${r.missing.device} missing ${r.missing.why}`);
        if (r) callLog(`C npu/${r.voice} on ms=${Date.now() - t0} ${perfInfo()}`);
      } catch (e: any) {
        callLog(`C failed, stay cpu: ${e?.message ?? e}`);
      }
      try { endCompute(); } catch { /* 다음에 한 번 CPU로 시작할 뿐 */ }
    })();
    return () => { alive = false; };
  }, [engine, enabled]);
}
