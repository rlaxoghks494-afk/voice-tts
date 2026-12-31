import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect, useRef, useState } from 'react';
import { Alert, AppState, PermissionsAndroid, Platform, Text } from 'react-native';
import { Button, Card, colors, styles, Toggle } from './ui';
import { SELFTEST } from './selftest';
import { CallPipe, type CallSettings, type Packet } from './voice/callPipe';

type Choice = { pkg: string; name: string };
type State = { active: boolean; text: string; inCall?: boolean };
declare class Calls extends NativeModule<{
  callInput: (p: Packet) => void;
  callReset: (e: { key: string }) => void;
  callStatus: (s: State) => void;
}> {
  apps(): Promise<Choice[]>;
  selected(): string[];
  save(apps: string[]): void;
  state(): State;
  overlay(): Promise<boolean>;
  problem?(): string;
  start(btMic: boolean, monitor: boolean): Promise<string>;
  setMonitor(on: boolean): void;
  setBtMic(on: boolean): void;
  setNoiseCut?(on: boolean): void;
  stop(): void;
  deliver(key: string, seq: number, pcm: Uint8Array): void;
}

const api = Platform.OS === 'android' ? requireOptionalNativeModule<Calls>('CallVoice') : null;
// 통화 변환은 화면(컴포넌트)과 따로, 앱이 살아 있는 동안 한 번만 연결해 둡니다.
// 그래서 최근 앱 화면에서 앱을 밀어 닫아도 알림이 떠 있는 동안 변환이 계속됩니다.
let latestSettings: CallSettings | null = null;
let piping = false;
function startPipe() {
  if (!api || piping) return;
  piping = true;
  const pipe = new CallPipe((key, seq, pcm) => api.deliver(key, seq, pcm));
  api.addListener('callReset', e => pipe.reset(e.key));
  api.addListener('callInput', p => { if (latestSettings) void pipe.push(p, latestSettings); });
}
// 알림의 '종료'로 껐으면 앱 화면으로 다시 돌아올 때까지 스스로 켜지 않습니다
let userOff = false;
const AUTO_MS = 3000;
const showError = () => Alert.alert('통화 팝업', '권한과 Shizuku 연결을 확인하고 다시 시도해 주세요.');

export function CallCard({ settings, blocked, onActive, btMic = false, monitor = false, setMonitor, ambientGate = false, setAmbientGate }: {
  settings: CallSettings; blocked: boolean; onActive: (active: boolean) => void; btMic?: boolean;
  monitor?: boolean; setMonitor?: (on: boolean) => void; ambientGate?: boolean; setAmbientGate?: (on: boolean) => void;
}) {
  const [state, setState] = useState(() => api?.state());
  const [waiting, setWaiting] = useState(false);
  // 블루투스 마이크 옵션을 바꾸면 켜 둔 통화 팝업에도 바로 알려 줍니다 (다음 변환 연결부터 적용)
  useEffect(() => { try { api?.setBtMic(btMic); } catch {} }, [btMic]);
  // 주변 소리 막기: 폰 잡음 제거도 같이 켜고 끔 (통화 중에도 바로 적용)
  useEffect(() => { try { api?.setNoiseCut?.(ambientGate); } catch {} }, [ambientGate, state?.active]);
  useEffect(() => { latestSettings = settings; }, [settings]);
  useEffect(() => {
    if (!api) return;
    startPipe();
    const sub = api.addListener('callStatus', (s) => {
      if (!s.active && s.text === '꺼짐') userOff = true; // 오류로 꺼지면 이유가 text에 들어 있음
      setState(s);
    });
    // 화면이 사라져도(최근 앱에서 밀어 닫기 등) 통화 변환은 멈추지 않습니다. 끄기는 알림의 '종료'로만.
    return () => sub.remove();
  }, []);
  // 팝업을 켜면 변환 엔진을 한 번 미리 돌려 둡니다. 첫 변환은 준비 작업 때문에 아주 느려서,
  // 통화 첫마디가 밀리고 뭉개졌습니다.
  const warmed = useRef<unknown>(null);
  useEffect(() => {
    const engine = settings.engine;
    if (!state?.active || state?.inCall || !engine || warmed.current === engine) return;
    warmed.current = engine;
    // 1.0.5 방식: 1초짜리 한 번만 (8번 돌리던 1.0.6~1.0.8은 팝업을 켜자마자 통화하면 첫 조각들이 밀렸음, 12-28 되돌림)
    const x = new Float32Array(16000);
    for (let i = 0; i < x.length; i++) x[i] = 0.1 * Math.sin(i / 8) * Math.sin(i / 3000);
    void engine.convert(x, { tailFrames: 50 }).catch(() => { warmed.current = null; });
  }, [state?.active, state?.inCall, settings.engine]);
  // 모델이 열리면 스스로 켭니다 (12-31 유인나님). 앱 화면이 보일 때만 시도: 안드로이드가 뒤에서는 마이크 서비스를 못 켜게 함.
  // 못 켜는 이유(Shizuku 꺼짐 등)가 풀리면 다시 켜고, 켠 뒤 오류로 꺼지는 일이 3번이면 앱 화면으로 다시 돌아올 때까지 멈춥니다
  const [why, setWhy] = useState('');
  const tries = useRef(0);
  // 실시간 변환 중에 돌아와도 놓치지 않게 자동 켜기와 따로 둠
  useEffect(() => {
    const back = AppState.addEventListener('change', (s) => { if (s === 'active') { userOff = false; tries.current = 0; } });
    return () => back.remove();
  }, []);
  const auto = !!api && !SELFTEST && !!settings.engine && !blocked && !waiting && state?.active === false;
  useEffect(() => {
    if (!auto || !api) return;
    const attempt = () => {
      if (userOff || AppState.currentState !== 'active' || tries.current >= 3) return;
      const problem = api.problem?.() ?? '';
      setWhy(problem);
      if (problem) return;
      tries.current++;
      api.start(btMic, monitor).then((reason) => setWhy(reason ?? ''), () => {});
    };
    attempt();
    const timer = setInterval(attempt, AUTO_MS);
    const back = AppState.addEventListener('change', (s) => { if (s === 'active') attempt(); });
    return () => { clearInterval(timer); back.remove(); };
  }, [auto, btMic, monitor]);
  // 팝업을 켜 둔 것만으로는 잠그지 않고, 실제로 통화가 잡혔을 때만 다른 기능을 잠급니다
  useEffect(() => { onActive(!!state?.inCall || waiting); }, [state?.inCall, waiting, onActive]);

  if (!api || !state || Number(Platform.Version) < 31) return null;
  // 켜져 있거나 아직 모델이 안 열렸으면 아무것도 안 보임. '꺼짐'은 직접 끈 것이라 이유가 아님
  const problem = state.active || !settings.engine ? '' : why || (state.text === '꺼짐' ? '' : state.text);
  const start = async () => {
    userOff = false;
    tries.current = 0;
    setWaiting(true);
    try {
      const permissions: (typeof PermissionsAndroid.PERMISSIONS)[keyof typeof PermissionsAndroid.PERMISSIONS][] = [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
      if (Number(Platform.Version) >= 33) permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      const granted = await PermissionsAndroid.requestMultiple(permissions);
      if (permissions.some(p => granted[p] !== PermissionsAndroid.RESULTS.GRANTED)) {
        Alert.alert('통화 팝업', '마이크와 알림 권한이 필요합니다.');
        return;
      }
      if (!await api.overlay()) {
        Alert.alert('통화 팝업', '다른 앱 위에 표시를 허용한 뒤 다시 시작하세요.');
        return;
      }
      const reason = await api.start(btMic, monitor);
      if (reason) Alert.alert('통화 팝업', reason);
    } catch { showError(); }
    finally { setWaiting(false); }
  };
  return (
    <Card title="통화 목소리" helpWarn="바꾸는 순간 잠깐 원음이 들리거나 끊길 수 있어요. 소리가 돌아오지 않으면 통화를 끝내고 폰을 다시 시작하세요."
      help={'이어폰으로 내 변환 목소리 듣기: 이어폰(유선·블루투스)으로 통화할 때만 들려요.\n\n' +
        '주변 소리 막기: TV·바람 소리가 내 목소리로 바뀌어 나가면 켜세요. 내 말보다 작은 소리는 변환하지 않아요. 말 시작이 살짝 잘리면 꺼 주세요. 통화 중에도 바로 바뀌어요.'}>
      <Toggle label="이어폰으로 내 변환 목소리 듣기" value={!!monitor}
        onChange={(on) => { setMonitor?.(on); try { api.setMonitor(on); } catch {} }} />
      <Toggle label="주변 소리 막기" value={!!ambientGate} onChange={(on) => setAmbientGate?.(on)} />
      {/* 통화 팝업 스위치는 없앰: 늘 자동으로 켜짐 (12-31 유인나님). 권한이나 Shizuku 때문에 못 켤 때만 이유와 함께 보이고, 누르면 권한을 물어봄 */}
      {problem ? <Button title="통화 팝업이 안 켜졌어요 · 눌러서 켜기" sub={problem} kind="secondary" busy={waiting} disabled={blocked} onPress={start} /> : null}
    </Card>
  );
}
