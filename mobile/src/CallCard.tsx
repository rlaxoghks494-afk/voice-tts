import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect, useRef, useState } from 'react';
import { Alert, PermissionsAndroid, Platform, Text } from 'react-native';
import { Button, Card, colors, styles } from './ui';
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
  start(btMic: boolean, monitor: boolean): Promise<string>;
  setMonitor(on: boolean): void;
  setBtMic(on: boolean): void;
  stop(): void;
  deliver(key: string, seq: number, pcm: string): void;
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
const showError = () => Alert.alert('통화 팝업', '권한과 Shizuku 연결을 확인하고 다시 시도해 주세요.');

export function CallCard({ settings, blocked, onActive, btMic = false, monitor = false, setMonitor, ambientGate = false, setAmbientGate, chunk = 50, setChunk }: {
  settings: CallSettings; blocked: boolean; onActive: (active: boolean) => void; btMic?: boolean;
  monitor?: boolean; setMonitor?: (on: boolean) => void; ambientGate?: boolean; setAmbientGate?: (on: boolean) => void;
  chunk?: number; setChunk?: (n: number) => void;
}) {
  const [state, setState] = useState(() => api?.state());
  const [waiting, setWaiting] = useState(false);
  // 블루투스 마이크 옵션을 바꾸면 켜 둔 통화 팝업에도 바로 알려 줍니다 (다음 변환 연결부터 적용)
  useEffect(() => { try { api?.setBtMic(btMic); } catch {} }, [btMic]);
  useEffect(() => { latestSettings = settings; }, [settings]);
  useEffect(() => {
    if (!api) return;
    startPipe();
    const sub = api.addListener('callStatus', setState);
    // 화면이 사라져도(최근 앱에서 밀어 닫기 등) 통화 변환은 멈추지 않습니다. 끄기는 '통화 팝업 끄기'나 알림의 '종료'로만.
    return () => sub.remove();
  }, []);
  // 팝업을 켜면 변환 엔진을 한 번 미리 돌려 둡니다. 첫 변환은 준비 작업 때문에 아주 느려서,
  // 통화 첫마디가 밀리고 뭉개졌습니다.
  const warmed = useRef<unknown>(null);
  useEffect(() => {
    const engine = settings.engine;
    if (!state?.active || state?.inCall || !engine || warmed.current === engine) return;
    warmed.current = engine;
    const x = new Float32Array(16000);
    for (let i = 0; i < x.length; i++) x[i] = 0.1 * Math.sin(i / 8) * Math.sin(i / 3000);
    void engine.convert(x, { tailFrames: 50 }).catch(() => { warmed.current = null; });
  }, [state?.active, state?.inCall, settings.engine]);
  // 팝업을 켜 둔 것만으로는 잠그지 않고, 실제로 통화가 잡혔을 때만 다른 기능을 잠급니다
  useEffect(() => { onActive(!!state?.inCall || waiting); }, [state?.inCall, waiting, onActive]);

  if (!api || !state || Number(Platform.Version) < 31) return null;
  const start = async () => {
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
    <Card title="통화 목소리" hint="기본 전화와, 통화 중 마이크를 쓰는 앱(카톡·디스코드·Session 등)을 자동으로 찾아요. 삼성 음성 녹음도 같이 변환돼요. 처음엔 내 목소리로 시작하고, 팝업에서 변환 목소리를 고르세요.">
      <Text style={styles.hint}>무선 디버깅으로 시작한 Shizuku가 필요해요. 기본 전화는 수화기·블루투스 이어폰·스피커폰 모두 바뀌어요. 스피커폰은 상대 목소리가 메아리로 섞일 수 있어 소리를 조금 줄여 주세요. 통화 통역과 음소거는 꺼 주세요.</Text>
      <Text style={[styles.hint, { color: colors.danger }]}>바꾸는 순간 잠깐 원음이 들리거나 끊길 수 있어요. 소리가 돌아오지 않으면 통화를 끝내고 폰을 다시 시작하세요.</Text>
      <Button title={monitor ? '이어폰으로 내 변환 목소리 듣기: 켜짐' : '이어폰으로 내 변환 목소리 듣기: 꺼짐'}
        kind={monitor ? undefined : 'secondary'}
        onPress={() => { const on = !monitor; setMonitor?.(on); try { api.setMonitor(on); } catch {} }} />
      <Text style={styles.small}>이어폰(유선·블루투스)으로 통화할 때만 들려요. 스피커·수화기에선 메아리 때문에 틀지 않아요. 통화 중에도 바로 켜고 끌 수 있어요.</Text>
      <Button title={ambientGate ? '주변 소리 막기: 켜짐' : '주변 소리 막기: 꺼짐'} kind={ambientGate ? undefined : 'secondary'}
        onPress={() => setAmbientGate?.(!ambientGate)} />
      <Text style={styles.small}>TV·바람 소리가 내 목소리로 바뀌어 나가면 켜세요. 내 말보다 작은 소리는 변환하지 않아요. 말 시작이 살짝 잘리면 꺼 주세요. 통화 중에도 바로 바뀌어요.</Text>
      <Button title={`조각 길이: ${chunk / 100}초${chunk === 50 ? ' (기본)' : ''}`} kind={chunk === 50 ? 'secondary' : undefined}
        onPress={() => setChunk?.(chunk === 50 ? 75 : chunk === 75 ? 100 : 50)} />
      <Text style={styles.small}>길게 하면 폰이 할 일이 줄어 덜 끊기는 대신 목소리가 늦게 나가요 (0.75초는 약 0.25~0.5초, 1초는 약 0.5초 더). 통화 중에도 바뀌어요.</Text>
      <Text style={styles.small}>{state.text}</Text>
      {state.active ? <Button title="통화 팝업 끄기" kind="danger" onPress={() => api.stop()} />
        : <Button title={settings.engine ? '통화 팝업 켜기' : '먼저 모델을 열어 주세요'} busy={waiting}
          disabled={blocked || !settings.engine} onPress={start} />}
    </Card>
  );
}
