import Constants from 'expo-constants';
import { useAudioPlayer } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, SafeAreaView, ScrollView, Text, TextInput, View } from 'react-native';

import * as api from './src/api';
import type { AudioFile, Profile, Settings } from './src/api';
import { RecordButton } from './src/Recorder';
import { Button, Card, colors, styles } from './src/ui';
import { useRealtime } from './src/useRealtime';

const defaultServer = (Constants.expoConfig?.extra?.serverUrl as string) ?? 'http://192.168.0.10:8000';

async function pickAudio(multiple = false): Promise<AudioFile[]> {
  const res = await DocumentPicker.getDocumentAsync({ type: 'audio/*', multiple, copyToCacheDirectory: true });
  if (res.canceled) return [];
  return res.assets.map((a) => ({ uri: a.uri, name: a.name, mimeType: a.mimeType }));
}

export default function App() {
  const [settings, setSettings] = useState<Settings>({ serverUrl: defaultServer, apiKey: '' });
  const [serverOk, setServerOk] = useState<boolean | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // 목소리 등록
  const [newName, setNewName] = useState('내 목소리');
  const [samples, setSamples] = useState<AudioFile[]>([]);
  // 파일 변환 / TTS 결과
  const [source, setSource] = useState<AudioFile | null>(null);
  const [text, setText] = useState('안녕하세요, 제 목소리로 읽어 주는 TTS입니다.');
  const [resultUri, setResultUri] = useState<string | null>(null);
  const player = useAudioPlayer(resultUri ? { uri: resultUri } : null);
  const realtime = useRealtime(settings);

  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try { await fn(); } catch (e: any) { Alert.alert('문제가 생겼어요', e?.message ?? String(e)); } finally { setBusy(null); }
  }, []);

  const refresh = useCallback(async () => {
    try {
      await api.health(settings);
      setServerOk(true);
      const list = await api.listProfiles(settings);
      setProfiles(list);
      setSelected((cur) => (cur && list.some((p) => p.name === cur) ? cur : list[0]?.name ?? null));
    } catch {
      setServerOk(false);
    }
  }, [settings]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (resultUri) player.play(); }, [resultUri, player]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <Text style={{ fontSize: 26, fontWeight: '800', color: colors.text, marginTop: 8 }}>내 목소리 TTS</Text>

        <Card title="서버 연결" hint="목소리 변환은 GPU가 있는 서버에서 처리합니다. 같은 와이파이의 PC 주소나 클라우드 서버 주소를 넣어 주세요.">
          <TextInput style={styles.input} value={settings.serverUrl} autoCapitalize="none" autoCorrect={false}
            onChangeText={(serverUrl) => setSettings((s) => ({ ...s, serverUrl }))} placeholder="http://192.168.0.10:8000" />
          <TextInput style={styles.input} value={settings.apiKey} autoCapitalize="none" secureTextEntry
            onChangeText={(apiKey) => setSettings((s) => ({ ...s, apiKey }))} placeholder="API 키 (서버에 설정한 경우)" />
          <Text style={styles.small}>{serverOk === null ? '확인 중…' : serverOk ? '● 연결됨' : '○ 연결 안 됨'}</Text>
          <Button title="다시 연결" kind="secondary" onPress={refresh} />
        </Card>

        <Card title="1. 내 목소리 등록" hint="조용한 곳에서 10~20초 정도 평소처럼 말해 주세요. 녹음 여러 개나 음성 파일을 함께 써도 됩니다.">
          <TextInput style={styles.input} value={newName} onChangeText={setNewName} placeholder="프로필 이름" />
          <View style={styles.row}>
            <View style={{ flex: 1 }}><RecordButton label="녹음하기" onRecorded={(f) => setSamples((s) => [...s, f])} /></View>
            <View style={{ flex: 1 }}><Button title="파일 추가" kind="secondary" onPress={async () => { const f = await pickAudio(true); setSamples((s) => [...s, ...f]); }} /></View>
          </View>
          {samples.map((s, i) => (
            <Text key={s.uri + i} style={styles.small} onPress={() => setSamples((cur) => cur.filter((_, j) => j !== i))}>🎙 {s.name}  (눌러서 빼기)</Text>
          ))}
          <Button title="목소리 등록" disabled={!samples.length || !newName.trim()} busy={busy === 'register'}
            onPress={() => run('register', async () => {
              const p = await api.createProfile(settings, newName.trim(), samples);
              setSamples([]);
              await refresh();
              setSelected(p.name);
              Alert.alert('등록 완료', `${p.name} (${p.seconds}초)`);
            })} />
        </Card>

        <Card title="사용할 목소리">
          {profiles.length === 0 ? <Text style={styles.small}>아직 등록한 목소리가 없습니다.</Text> : null}
          <View style={styles.row}>
            {profiles.map((p) => (
              <Pressable key={p.name} onPress={() => setSelected(p.name)}
                onLongPress={() => Alert.alert('삭제할까요?', p.name, [{ text: '취소' }, { text: '삭제', style: 'destructive', onPress: () => run('delete', async () => { await api.deleteProfile(settings, p.name); await refresh(); }) }])}
                style={[styles.chip, { borderColor: selected === p.name ? colors.primary : colors.border, backgroundColor: selected === p.name ? '#EEF0FF' : '#FFF' }]}>
                <Text style={{ color: colors.text }}>{p.name} · {p.seconds}초</Text>
              </Pressable>
            ))}
          </View>
        </Card>

        <Card title="2. 글자를 내 목소리로 (TTS)">
          <TextInput style={[styles.input, { minHeight: 90, textAlignVertical: 'top' }]} multiline value={text} onChangeText={setText} />
          <Button title="내 목소리로 읽기" disabled={!selected || !text.trim()} busy={busy === 'tts'}
            onPress={() => run('tts', async () => setResultUri(await api.textToSpeech(settings, selected!, text)))} />
        </Card>

        <Card title="3. 녹음·음성 파일을 내 목소리로" hint="다른 사람 목소리나 녹음 파일의 말투는 그대로 두고 목소리만 바꿉니다.">
          <View style={styles.row}>
            <View style={{ flex: 1 }}><RecordButton label="녹음하기" onRecorded={setSource} /></View>
            <View style={{ flex: 1 }}><Button title="파일 선택" kind="secondary" onPress={async () => { const [f] = await pickAudio(); if (f) setSource(f); }} /></View>
          </View>
          {source ? <Text style={styles.small}>🎧 {source.name}</Text> : null}
          <Button title="내 목소리로 변환" disabled={!selected || !source} busy={busy === 'convert'}
            onPress={() => run('convert', async () => setResultUri(await api.convertFile(settings, selected!, source!)))} />
        </Card>

        {resultUri ? (
          <Card title="결과">
            <View style={styles.row}>
              <View style={{ flex: 1 }}><Button title="다시 듣기" kind="secondary" onPress={() => { player.seekTo(0); player.play(); }} /></View>
              <View style={{ flex: 1 }}><Button title="멈추기" kind="secondary" onPress={() => player.pause()} /></View>
            </View>
            <Text style={styles.small}>저장 위치: {resultUri}</Text>
          </Card>
        ) : null}

        <Card title="4. 실시간 변환" hint="말하면 바로 내 목소리로 바뀌어 나옵니다. 이어폰을 꽂고 쓰세요. 일반 전화 통화 안으로는 넣을 수 없습니다(휴대폰 OS 제한).">
          <Text style={styles.small}>
            {realtime.status === 'live' ? '● 변환 중' : realtime.status === 'connecting' ? '연결 중…' : realtime.error ?? '대기 중'}
          </Text>
          {realtime.status === 'live' || realtime.status === 'connecting'
            ? <Button title="실시간 변환 멈추기" kind="danger" onPress={realtime.stop} />
            : <Button title="실시간 변환 시작" disabled={!selected} onPress={() => realtime.start(selected!)} />}
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}
