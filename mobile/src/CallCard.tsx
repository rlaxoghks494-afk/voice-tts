import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';
import { useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Modal, PermissionsAndroid, Platform, Pressable, SafeAreaView, Text, TextInput, View } from 'react-native';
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
  start(): Promise<string>;
  stop(): void;
  deliver(key: string, seq: number, pcm: string): void;
}

const api = Platform.OS === 'android' ? requireOptionalNativeModule<Calls>('CallVoice') : null;
const showError = () => Alert.alert('통화 팝업', '권한과 Shizuku 연결을 확인하고 다시 시도해 주세요.');

export function CallCard({ settings, blocked, onActive }: {
  settings: CallSettings; blocked: boolean; onActive: (active: boolean) => void;
}) {
  const [state, setState] = useState(() => api?.state());
  const [selected, setSelected] = useState(() => api?.selected() ?? []);
  const [apps, setApps] = useState<Choice[] | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [waiting, setWaiting] = useState(false);
  const latest = useRef(settings);
  useEffect(() => { latest.current = settings; }, [settings]);
  useEffect(() => {
    if (!api) return;
    const pipe = new CallPipe((key, seq, pcm) => api.deliver(key, seq, pcm));
    const subs = [
      api.addListener('callReset', e => pipe.reset(e.key)),
      api.addListener('callInput', p => { void pipe.push(p, latest.current); }),
      api.addListener('callStatus', setState),
    ];
    return () => {
      pipe.reset('');
      subs.forEach(s => s.remove());
      api.stop();
    };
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
  const choose = async () => {
    try {
      const choices = await api.apps();
      setDraft(selected.filter(pkg => choices.some(a => a.pkg === pkg)));
      setSearch('');
      setApps(choices);
    } catch { showError(); }
  };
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
      const reason = await api.start();
      if (reason) Alert.alert('통화 팝업', reason);
    } catch { showError(); }
    finally { setWaiting(false); }
  };
  return (
    <Card title="통화 목소리 · 실험 기능" hint="선택한 통화를 감지하면 내 목소리로 시작합니다. 팝업에서 변환 목소리를 직접 선택하세요.">
      <Button title={selected.length ? '통화 앱 선택 · ' + selected.length + '개' : '통화 앱 선택'} kind="secondary"
        disabled={state.active || waiting} onPress={choose} />
      <Text style={styles.hint}>무선 디버깅으로 시작한 Shizuku가 필요합니다. 폴드8 국내판 안드로이드 17의 기본 전화는 수화기에서만 변환을 시도합니다. 통화 통역과 음소거는 꺼 주세요.</Text>
      <Text style={[styles.hint, { color: colors.danger }]}>상대방의 동의를 받아 시험하세요. 전환이나 복구 중 원음이 들리거나 통화 소리가 끊길 수 있습니다. 소리가 복구되지 않으면 통화를 끝내고 기기를 다시 시작하세요.</Text>
      <Text style={styles.small}>{state.text}</Text>
      {state.active ? <Button title="통화 팝업 끄기" kind="danger" onPress={() => api.stop()} />
        : <Button title={settings.engine ? '통화 팝업 켜기' : '먼저 모델을 열어 주세요'} busy={waiting}
          disabled={blocked || !settings.engine || !selected.length} onPress={start} />}
      <Modal visible={apps !== null} animationType="slide" onRequestClose={() => setApps(null)}>
        <SafeAreaView style={{ flex: 1, backgroundColor: colors.card }}>
          <View style={{ flex: 1, gap: 12, padding: 20, paddingVertical: 38 }}>
            <Text style={styles.title}>통화 앱 선택</Text>
            <Text style={styles.hint}>기본 전화 변환은 SM-F971N 안드로이드 17에서만 시도합니다. 다른 기기는 송신 경로만 검사합니다. 인터넷 통화는 원하는 앱을 고르세요.</Text>
            <TextInput style={styles.input} value={search} onChangeText={setSearch} placeholder="앱 이름 검색" placeholderTextColor={colors.sub} />
            <FlatList data={(apps ?? []).filter(a => (a.name + (a.pkg === '@phone' ? ' 삼성 전화 일반 통화' : '')).toLowerCase().includes(search.trim().toLowerCase()))}
              keyExtractor={item => item.pkg} keyboardShouldPersistTaps="handled"
              ListEmptyComponent={<Text style={styles.small}>일치하는 앱이 없습니다.</Text>}
              renderItem={({ item }) => {
                const checked = draft.includes(item.pkg);
                return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked }}
                  style={{ paddingVertical: 15, borderBottomWidth: 1, borderColor: colors.border }}
                  onPress={() => setDraft(d => d.includes(item.pkg) ? d.filter(p => p !== item.pkg) : [...d, item.pkg])}>
                  <Text style={{ fontSize: 16, color: checked ? colors.primary : colors.text }}>{checked ? '✓   ' : '○   '}{item.name}</Text>
                  <Text style={styles.small}>{item.pkg === '@phone' ? '일반 통화 · 수화기 전용' : item.pkg}</Text>
                </Pressable>;
              }} />
            <View style={styles.row}>
              <View style={{ flex: 1 }}><Button title="취소" kind="secondary" onPress={() => setApps(null)} /></View>
              <View style={{ flex: 1 }}><Button title={'저장 · ' + draft.length + '개'} onPress={() => {
                api.save(draft); setSelected(draft); setApps(null);
              }} /></View>
            </View>
          </View>
        </SafeAreaView>
      </Modal>
    </Card>
  );
}
