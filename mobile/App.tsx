import { useAudioPlayer } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Platform, SafeAreaView, ScrollView, Text, TextInput, View } from 'react-native';

import { AudioFile, RecordButton } from './src/Recorder';
import { installSelftestModels, runSelftest, SELFTEST } from './src/selftest';
import { Button, Card, colors, styles } from './src/ui';
import { normalize, SR_16K } from './src/voice/dsp';
import type { VoiceEngine } from './src/voice/engine';
import { clearCrashMarker, crashedWhileLoading, hasModel, importModelFiles, loadEngine, MODEL_FILES } from './src/voice/model';
import { convertLong } from './src/voice/stream';
import { useRealtime } from './src/voice/useRealtime';
import { encodeWav } from './src/voice/wav';

async function pickAudio(): Promise<AudioFile | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: 'audio/*', copyToCacheDirectory: true });
  return res.canceled ? null : { uri: res.assets[0].uri, name: res.assets[0].name, mimeType: res.assets[0].mimeType };
}

/** 아무 음성 파일이나 16kHz 모노로 읽기 */
async function load16k(uri: string): Promise<Float32Array> {
  const { decodeAudioData } = require('react-native-audio-api') as typeof import('react-native-audio-api');
  const buf = await decodeAudioData(uri.replace(/^file:\/\//, ''), SR_16K);
  if (buf.numberOfChannels === 1) return Float32Array.from(buf.getChannelData(0));
  const a = buf.getChannelData(0);
  const b = buf.getChannelData(1);
  return Float32Array.from(a, (v, i) => (v + b[i]) / 2);
}

function saveWav(x: Float32Array, sr: number, prefix: string): string {
  const file = new File(Paths.document, `${prefix}-${Date.now()}.wav`);
  file.create({ overwrite: true });
  file.write(encodeWav(x, sr));
  return file.uri;
}

export default function App() {
  const [engine, setEngine] = useState<VoiceEngine | null>(null);
  const [modelState, setModelState] = useState<'none' | 'loaded-not-open' | 'loading' | 'ready' | 'error'>(hasModel() ? 'loaded-not-open' : 'none');
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [semitones, setSemitones] = useState(0);

  const [source, setSource] = useState<AudioFile | null>(null);
  const [text, setText] = useState('안녕하세요, 제 목소리로 읽어 주는 TTS입니다.');
  const [resultUri, setResultUri] = useState<string | null>(null);
  const player = useAudioPlayer(resultUri ? { uri: resultUri } : null);
  const realtime = useRealtime();

  const openModel = useCallback(async () => {
    setModelState('loading');
    try {
      const e = await loadEngine();
      setEngine(e);
      setModelState('ready');
      if (SELFTEST) { console.log('SELFTEST loaded'); await runSelftest(e); }
    } catch (e: any) {
      setModelState('error');
      if (SELFTEST) console.log(`SELFTEST FAIL load ${e?.message ?? e}`);
      Alert.alert('모델을 불러오지 못했어요', e?.message ?? String(e));
    }
  }, []);

  useEffect(() => {
    if (SELFTEST) {
      console.log('SELFTEST start');
      installSelftestModels().then(openModel).catch((e) => console.log(`SELFTEST FAIL install ${e?.message ?? e}`));
      return;
    }
    // 앱을 켤 때 모델을 자동으로 열지 않습니다 (모델 때문에 앱이 안 켜지는 일이 없도록).
    const crashed = crashedWhileLoading();
    if (crashed) {
      Alert.alert('지난번에 모델을 열다가 앱이 꺼졌어요', `"${crashed}" 단계에서 꺼졌어요. 이 화면을 찍어서 보내 주세요.`);
      clearCrashMarker();
    }
  }, [openModel]);
  useEffect(() => { if (resultUri) player.play(); }, [resultUri, player]);

  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setProgress(null);
    try { await fn(); } catch (e: any) { Alert.alert('문제가 생겼어요', e?.message ?? String(e)); } finally { setBusy(null); setProgress(null); }
  }, []);

  const convertAndSave = useCallback(async (wav16k: Float32Array, prefix: string) => {
    if (!engine) return;
    const t0 = Date.now();
    const y = await convertLong((w, t) => engine.convert(w, { semitones, tailFrames: t }), engine.outHop, wav16k, setProgress);
    setResultUri(saveWav(normalize(y), engine.sr, prefix));
    console.log(`변환 ${(wav16k.length / SR_16K).toFixed(1)}초 → ${((Date.now() - t0) / 1000).toFixed(1)}초 걸림`);
  }, [engine, semitones]);

  const ready = modelState === 'ready' && !!engine;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <Text style={{ fontSize: 26, fontWeight: '800', color: colors.text, marginTop: 8 }}>내 목소리 TTS</Text>
        <Text style={styles.small}>모든 변환은 인터넷 없이 이 폰 안에서 처리됩니다.</Text>

        <Card title="내 목소리 모델"
          hint={'드라이브 voice-tts/model 에서 voice.onnx 와 contentvec.onnx 를 골라 주세요. 나머지는 없어도 돼요. 여러 번 나눠 골라도 합쳐집니다.'}>
          <Text style={styles.small}>
            {modelState === 'ready' ? `● 준비됨: ${engine?.meta.name} (${engine!.sr / 1000}kHz)` : modelState === 'loading' ? '불러오는 중…' : modelState === 'error' ? '○ 불러오기 실패' : modelState === 'loaded-not-open' ? '✓ 모델 파일이 들어 있어요. 아래 "모델 열기"를 눌러 주세요.' : '○ 아직 모델이 없습니다'}
          </Text>
          <Button title={ready ? '다른 모델로 바꾸기' : '모델 파일 불러오기'} kind={ready ? 'secondary' : 'primary'} busy={modelState === 'loading'}
            onPress={async () => {
              const res = await DocumentPicker.getDocumentAsync({ type: '*/*', multiple: true, copyToCacheDirectory: false });
              if (res.canceled) return;
              setModelState('loading');
              let missing: string[];
              try {
                missing = await importModelFiles(res.assets.map((a) => ({ uri: a.uri, name: a.name })));
              } catch (e: any) {
                setModelState(hasModel() ? 'loaded-not-open' : 'none');
                Alert.alert('파일을 넣지 못했어요', e?.message ?? String(e));
                return;
              }
              setModelState(hasModel() ? 'loaded-not-open' : 'none');
              if (missing.length) { Alert.alert('파일이 빠졌어요', `다음 파일도 함께 골라 주세요:\n${missing.join('\n')}`); return; }
              setEngine(null);
              setModelState('loaded-not-open');
            }} />
          {(modelState === 'loaded-not-open' || modelState === 'error') && hasModel() && (
            <Button title="모델 열기" onPress={openModel} />
          )}
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>음높이 조절: {semitones > 0 ? `+${semitones}` : semitones} 반음{'\n'}(남자↔여자 목소리를 바꿀 때 ±12 정도)</Text>
            <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setSemitones((s) => Math.max(-12, s - 1))} /></View>
            <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setSemitones((s) => Math.min(12, s + 1))} /></View>
          </View>
        </Card>

        <Card title="1. 글자를 내 목소리로 (TTS)" hint="폰에 들어 있는 한국어 TTS로 먼저 읽은 뒤, 그 소리를 내 목소리로 바꿉니다.">
          <TextInput style={[styles.input, { minHeight: 90, textAlignVertical: 'top' }]} multiline value={text} onChangeText={setText} />
          <Button title="내 목소리로 읽기" disabled={!ready || !text.trim() || Platform.OS !== 'android'} busy={busy === 'tts'}
            onPress={() => run('tts', async () => {
              const { synthesizeToFile } = require('./modules/phone-tts') as typeof import('./modules/phone-tts');
              const wavUri = await synthesizeToFile(text.trim());
              await convertAndSave(await load16k(wavUri), 'tts');
            })} />
        </Card>

        <Card title="2. 녹음·음성 파일을 내 목소리로" hint="원래 말투와 억양은 그대로 두고 목소리만 바꿉니다.">
          <View style={styles.row}>
            <View style={{ flex: 1 }}><RecordButton label="녹음하기" onRecorded={setSource} /></View>
            <View style={{ flex: 1 }}><Button title="파일 선택" kind="secondary" onPress={async () => { const f = await pickAudio(); if (f) setSource(f); }} /></View>
          </View>
          {source ? <Text style={styles.small}>🎧 {source.name}</Text> : null}
          <Button title={busy === 'convert' && progress !== null ? `변환 중… ${Math.round(progress * 100)}%` : '내 목소리로 변환'}
            disabled={!ready || !source} busy={busy === 'convert' && progress === null}
            onPress={() => run('convert', async () => convertAndSave(await load16k(source!.uri), 'converted'))} />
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

        <Card title="3. 실시간 변환" hint="말하면 0.5~1초 뒤에 내 목소리로 나옵니다. 꼭 이어폰을 쓰세요. 일반 전화 통화 안으로는 넣을 수 없습니다(안드로이드 제한).">
          <Text style={styles.small}>
            {realtime.status === 'live' ? `● 변환 중${realtime.lagMs !== null ? ` · 블록 처리 ${realtime.lagMs}ms (400ms보다 작아야 끊기지 않음)` : ''}` : realtime.status === 'starting' ? '시작하는 중…' : realtime.error ?? '대기 중'}
          </Text>
          {realtime.status === 'live' || realtime.status === 'starting'
            ? <Button title="실시간 변환 멈추기" kind="danger" onPress={realtime.stop} />
            : <Button title="실시간 변환 시작" disabled={!ready} onPress={() => realtime.start(engine!, semitones)} />}
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}
