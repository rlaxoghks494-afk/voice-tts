import { useAudioPlayer } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Platform, Pressable, SafeAreaView, ScrollView, Text, TextInput, View } from 'react-native';

import { CallCard } from './src/CallCard';
import { checkLastExit, loadPrefs, recordJsErrors, savePrefs } from './src/prefs';

recordJsErrors();
import { AudioFile, RecordButton } from './src/Recorder';
import { installSelftestModels, runSelftest, SELFTEST } from './src/selftest';
import { Button, Card, colors, styles } from './src/ui';
import { SR_16K } from './src/voice/dsp';
import { DEFAULT_INDEX_RATE, type VoiceEngine } from './src/voice/engine';
import { DEFAULT_TONE, type Tone } from './src/voice/timbre';
import { clearCrashMarker, crashedWhileLoading, hasModel, importModelFiles, loadEngine, loadProfile, saveProfile, setFastCompute, setComputeCores, setPitchModel, withPitchReader, activeModelId, deleteModel, listModels, setActiveModel } from './src/voice/model';
import { convertToFile, measureProfile } from './src/voice/pipeline';
import { profileFromFile } from './src/voice/profile';
import { useRealtime } from './src/voice/useRealtime';
import { renderReading, type Ending } from './src/voice/reading';
import { load16k } from './src/voice/load';

async function pickAudio(): Promise<AudioFile | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: 'audio/*', copyToCacheDirectory: true });
  return res.canceled ? null : { uri: res.assets[0].uri, name: res.assets[0].name, mimeType: res.assets[0].mimeType };
}

// 선택한 원본은 그대로 두고 등록용 캐시 사본만 해제합니다.
async function readRegistrationAudio(uri: string) {
  try {
    return await load16k(uri);
  } catch {
    throw new Error('녹음 파일을 읽지 못했어요. 재생할 수 있는 음성 파일인지 확인해 주세요.');
  } finally {
    try {
      const copy = new File(uri);
      if (copy.uri.startsWith(new Directory(Paths.cache, 'DocumentPicker').uri.replace(/\/?$/, '/')) && copy.exists) copy.delete();
    } catch { /* 캐시 정리가 등록을 막지 않게 합니다. */ }
  }
}

export default function App() {
  const [engine, setEngine] = useState<VoiceEngine | null>(null);
  const [models, setModels] = useState(() => listModels());
  const [activeId, setActiveId] = useState(() => activeModelId());
  const refreshModels = () => { setModels(listModels()); setActiveId(activeModelId()); };
  const [modelState, setModelState] = useState<'none' | 'loaded-not-open' | 'loading' | 'ready' | 'error'>(hasModel() ? 'loaded-not-open' : 'none');
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [prefs] = useState(loadPrefs);
  const [semitones, setSemitones] = useState(prefs.semitones ?? 0);
  const [indexRate, setIndexRate] = useState(prefs.indexRate ?? DEFAULT_INDEX_RATE);
  const [speakerMode, setSpeakerMode] = useState(prefs.speakerMode ?? false);
  const [tone, setTone] = useState<Tone>(() => ({ ...DEFAULT_TONE, ...((prefs.tone as Partial<Tone>) ?? {}) }));
  const [ttsRate, setTtsRate] = useState(prefs.ttsRate ?? 1);
  const [btMic, setBtMic] = useState(prefs.btMic ?? false);
  const [monitor, setMonitor] = useState(prefs.monitor ?? false);
  const [ambientGate, setAmbientGate] = useState(prefs.ambientGate ?? false);
  const [fastCompute, setFastComputeState] = useState(prefs.fastCompute ?? false);
  const [cores, setCores] = useState(prefs.cores ?? 4);
  const [fcpe, setFcpe] = useState(prefs.pitchModel === 'fcpe');
  const [profile, setProfile] = useState(() => { try { return loadProfile(); } catch { return null; } });

  const [callWatch, setCallWatch] = useState(false);
  // 통화가 시작되면 앱의 실시간 변환은 멈춥니다 (마이크와 변환 엔진을 통화에 넘김)
  useEffect(() => { if (callWatch) void realtimeStopRef.current?.(); }, [callWatch]);
  const realtimeStopRef = useRef<(() => Promise<void>) | null>(null);
  const [recording, setRecording] = useState(false);
  const [source, setSource] = useState<AudioFile | null>(null);
  const [text, setText] = useState(prefs.text ?? '안녕하세요, 제 목소리로 읽어 주는 TTS입니다.');
  useEffect(() => { savePrefs({ semitones, indexRate, speakerMode, tone, ttsRate, text, btMic, monitor, fastCompute }); }, [semitones, indexRate, speakerMode, tone, ttsRate, text, btMic, monitor, fastCompute]);
  const [resultUri, setResultUri] = useState<string | null>(null);
  const player = useAudioPlayer(resultUri ? { uri: resultUri } : null);
  const realtime = useRealtime();
  realtimeStopRef.current = realtime.stop;
  const { setParams } = realtime;

  const openModel = useCallback(async () => {
    setModelState('loading');
    try {
      // 가상 폰 테스트는 빠른 계산 쪽을 확인합니다 (안 되면 자동으로 기본 계산)
      setFastCompute(SELFTEST || (loadPrefs().fastCompute ?? false));
      setComputeCores(loadPrefs().cores ?? 4);
      setPitchModel(SELFTEST || loadPrefs().pitchModel === 'fcpe' ? 'fcpe' : 'swift');
      // 다시 열 때는 예전 모델을 먼저 닫아 메모리가 두 배로 쌓이지 않게 합니다
      setEngine((old) => { old?.close(); return null; });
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
    // 앱을 다시 켜거나 업데이트해도 넣어 둔 모델을 자동으로 엽니다.
    // 단, 지난번에 모델을 열다가 앱이 꺼졌다면 자동으로 열지 않습니다 (앱이 계속 꺼지는 일이 없도록).
    const exited = checkLastExit();
    if (exited) Alert.alert('지난번에 앱이 꺼졌어요', exited + '\n\n이 화면을 찍어서 보내 주시면 원인을 고칠 수 있어요.');
    const crashed = crashedWhileLoading();
    if (crashed) {
      Alert.alert('지난번에 모델을 열다가 앱이 꺼졌어요', `"${crashed}" 단계에서 꺼졌어요. 이 화면을 찍어서 보내 주세요.`);
      clearCrashMarker();
    } else if (hasModel()) {
      openModel();
    }
  }, [openModel]);
  useEffect(() => { if (resultUri) player.play(); }, [resultUri, player]);

  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setProgress(null);
    try { await fn(); } catch (e: any) { Alert.alert('문제가 생겼어요', e?.message ?? String(e)); } finally { setBusy(null); setProgress(null); }
  }, []);

  const convertAndSave = useCallback(async (wav16k: Float32Array, prefix: string, endings?: Ending[]) => {
    if (!engine) return;
    const t0 = Date.now();
    const r = await convertToFile(engine, wav16k, semitones, prefix, setProgress, indexRate, profile, tone, endings);
    setResultUri(r.uri);
    console.log(`변환 ${(wav16k.length / SR_16K).toFixed(1)}초 → ${((Date.now() - t0) / 1000).toFixed(1)}초 걸림`);
  }, [engine, semitones, indexRate, profile, tone]);

  const ready = modelState === 'ready' && !!engine;
  const registering = busy === 'register';
  const registerFile = () => run('register', async () => {
    const file = await pickAudio();
    if (!file) return;
    const samples = await readRegistrationAudio(file.uri);
    const next = await withPitchReader(ready ? engine : null, (reader) => profileFromFile(reader, samples));
    if (!next) throw new Error('말소리가 부족해요. 혼자서 평소처럼 10초 정도 말한 파일을 골라 주세요.');
    if (profile) {
      const replace = await new Promise<boolean>((resolve) => {
        Alert.alert('내 목소리 설정을 바꿀까요?', `${file.name}에서 측정한 음높이(${next.pitchHz}Hz), 억양 폭, 음색으로 바꿉니다.`, [
          { text: '취소', style: 'cancel', onPress: () => resolve(false) },
          { text: '바꾸기', onPress: () => resolve(true) },
        ], { cancelable: true, onDismiss: () => resolve(false) });
      });
      if (!replace) return;
    }
    saveProfile(next);
    setProfile(next);
    Alert.alert('내 목소리 등록 완료', `${file.name}의 음높이(${next.pitchHz}Hz), 억양 폭, 음색을 저장했어요.`);
  });
  // 실시간 도중에 조절해도 바로 반영
  useEffect(() => { setParams(semitones, indexRate, profile, speakerMode, tone); }, [setParams, semitones, indexRate, profile, speakerMode, tone]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style="dark" />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <Text style={{ fontSize: 26, fontWeight: '800', color: colors.text, marginTop: 8 }}>내 목소리 TTS</Text>
        <Text style={styles.small}>모든 변환은 인터넷 없이 이 폰 안에서 처리됩니다.</Text>
        <Text style={styles.small}>버전 {process.env.EXPO_PUBLIC_BUILD ?? '개발용'}</Text>

        <Card title="내 목소리 모델"
          hint={'드라이브 voice-tts/model 에서 voice.onnx, contentvec.onnx, index.onnx 를 골라 주세요. voice.onnx를 넣을 때마다 새 모델로 따로 저장돼서, 여러 모델을 넣고 골라 쓸 수 있어요. contentvec.onnx는 한 번만 넣으면 모든 모델이 같이 써요.'}>
          <Text style={styles.small}>
            {modelState === 'ready' ? `● 준비됨: ${engine?.meta.name} (${engine!.sr / 1000}kHz)` : modelState === 'loading' ? '불러오는 중…' : modelState === 'error' ? '○ 불러오기 실패' : modelState === 'loaded-not-open' ? '✓ 모델 파일이 들어 있어요. 아래 "모델 열기"를 눌러 주세요.' : '○ 아직 모델이 없습니다'}
          </Text>
          {models.length > 1 ? (
            <>
              <Text style={styles.small}>넣어 둔 모델 ({models.length}개) · 눌러서 바꾸기</Text>
              {models.map((m) => (
                <Button key={m.id || 'first'} title={`${m.id === activeId ? '● ' : ''}${m.name}`}
                  kind={m.id === activeId ? undefined : 'secondary'}
                  disabled={registering || callWatch || modelState === 'loading' || realtime.status === 'live' || (m.id === activeId && ready)}
                  onPress={() => { setActiveModel(m.id); refreshModels(); openModel(); }} />
              ))}
              <Button title="지금 모델 지우기" kind="danger" disabled={registering || callWatch || modelState === 'loading' || realtime.status === 'live'}
                onPress={() => Alert.alert('모델 지우기', `"${models.find((m) => m.id === activeId)?.name}" 모델을 지울까요? 내 목소리 등록은 그대로예요.`, [
                  { text: '취소', style: 'cancel' },
                  { text: '지우기', style: 'destructive', onPress: () => { setEngine((old) => { old?.close(); return null; }); deleteModel(activeId); refreshModels(); setModelState(hasModel() ? 'loaded-not-open' : 'none'); } },
                ])} />
            </>
          ) : null}
          <Button title={models.length ? '모델 추가하기' : '모델 파일 불러오기'} kind={ready ? 'secondary' : 'primary'} disabled={registering || callWatch} busy={modelState === 'loading'}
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
              refreshModels();
              setModelState(hasModel() ? 'loaded-not-open' : 'none');
              if (missing.length) { Alert.alert('파일이 빠졌어요', `다음 파일도 함께 골라 주세요:\n${missing.join('\n')}`); return; }
              setEngine((old) => { old?.close(); return null; });
              setModelState('loaded-not-open');
            }} />
          {(modelState === 'loaded-not-open' || modelState === 'error') && hasModel() && (
            <Button title="모델 열기" disabled={registering} onPress={openModel} />
          )}
          <Button
            title={fastCompute ? '빠른 계산(XNNPACK): 켜짐' : '빠른 계산(XNNPACK): 꺼짐'}
            kind={fastCompute ? undefined : 'secondary'}
            onPress={() => setFastComputeState((v) => { savePrefs({ fastCompute: !v }); return !v; })}
          />
          <Button
            title={`계산에 쓸 코어: ${cores}개${cores === 4 ? ' (기본)' : ''}`}
            kind={cores === 4 ? 'secondary' : undefined}
            onPress={() => setCores((v) => { const n = v === 4 ? 6 : 4; savePrefs({ cores: n }); return n; })}
          />
          <Text style={styles.small}>코어를 6개로 늘리면 계산이 빨라져 덜 끊길 수 있지만, 폰이 더 뜨거워지고 통화 앱이 느려질 수도 있어요. "다른 모델로 바꾸기" 후 적용돼요.</Text>
          <Text style={styles.small}>폰 칩에 맞춘 계산 방식이에요. 끊김이 줄 수 있어요. 앱을 다시 켜거나 "다른 모델로 바꾸기" 후 적용되고, 안 맞는 폰이면 자동으로 기본 계산을 써요.</Text>
          <Button
            title={fcpe ? '음높이 읽기: FCPE (더 부드럽게)' : '음높이 읽기: SWIFT (기본)'}
            kind={fcpe ? undefined : 'secondary'}
            onPress={() => setFcpe((v) => { savePrefs({ pitchModel: v ? 'swift' : 'fcpe' }); return !v; })}
          />
          <Text style={styles.small}>목소리가 떨리거나 음이 튀면 FCPE를 켜 보세요. 실시간 변환에서 음높이를 더 고르게 읽어요. 조금 더 계산해서 폰이 더 일할 수 있어요.</Text>
          <Text style={styles.small}>{engine ? `지금 쓰는 방식: ${engine.f0Hop === 160 ? 'FCPE' : 'SWIFT'}` : ''}</Text>
          <Button title="녹음 파일로 내 목소리 등록" kind="secondary" busy={registering}
            disabled={callWatch || recording || !!busy || modelState === 'loading' || realtime.status === 'live' || realtime.status === 'starting'}
            onPress={registerFile} />
          <Text style={styles.small}>{registering ? '파일을 선택하면 목소리를 분석합니다.' :
            profile ? `등록됨 · 음높이 ${profile.pitchHz}Hz · 억양 폭과 음색 반영` : '혼자 말한 녹음 파일을 고르면 내 목소리 높이와 음색을 재서 저장해요. 아래 2번에서 직접 녹음해도 돼요.'}</Text>
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>음높이 조절: {semitones > 0 ? `+${semitones}` : semitones} 반음{'\n'}(남자↔여자 목소리를 바꿀 때 ±12 정도)</Text>
            <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setSemitones((s) => Math.max(-12, s - 1))} /></View>
            <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setSemitones((s) => Math.min(12, s + 1))} /></View>
          </View>
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>억양 크기: {Math.round(tone.expression * 100)}%{'\n'}(낮추면 차분하고 밋밋하게, 높이면 오르내림이 크게)</Text>
            <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setTone((t) => ({ ...t, expression: Math.max(0.5, Math.round((t.expression - 0.1) * 10) / 10) }))} /></View>
            <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setTone((t) => ({ ...t, expression: Math.min(1.5, Math.round((t.expression + 0.1) * 10) / 10) }))} /></View>
          </View>
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>목소리 밝기: {tone.brightness > 0 ? `+${tone.brightness}` : tone.brightness}{'\n'}(낮추면 굵고 따뜻하게, 높이면 맑고 또렷하게)</Text>
            <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setTone((t) => ({ ...t, brightness: Math.max(-6, t.brightness - 1) }))} /></View>
            <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setTone((t) => ({ ...t, brightness: Math.min(6, t.brightness + 1) }))} /></View>
          </View>
          {ready && (engine!.hasIndex ? (
            <View style={[styles.row, { alignItems: 'center' }]}>
              <Text style={[styles.small, { flex: 1 }]}>닮은 정도(인덱스): {Math.round(indexRate * 100)}%{'\n'}(높일수록 내 녹음에 가깝게, 너무 높으면 발음이 뭉개질 수 있어요)</Text>
              <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setIndexRate((r) => Math.max(0, Math.round((r - 0.1) * 10) / 10))} /></View>
              <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setIndexRate((r) => Math.min(1, Math.round((r + 0.1) * 10) / 10))} /></View>
            </View>
          ) : (
            <Text style={styles.small}>index.onnx가 없어요. Colab 4번으로 만든 index.onnx를 넣으면 목소리가 더 닮아요.</Text>
          ))}
        </Card>

        <CallCard btMic={btMic} monitor={monitor} setMonitor={setMonitor} settings={{ engine: ready ? engine : null, profile, tone, indexRate, semitones, ambientGate }}
          ambientGate={ambientGate} setAmbientGate={(on) => { setAmbientGate(on); savePrefs({ ambientGate: on }); }}
          blocked={recording || !!busy || realtime.status === 'live' || realtime.status === 'starting'}
          onActive={setCallWatch} />

        <Card title="1. 글자를 내 목소리로 (TTS)" hint="폰에 들어 있는 한국어 TTS로 먼저 읽은 뒤, 그 소리를 내 목소리로 바꿉니다.">
          <TextInput style={[styles.input, { minHeight: 90, textAlignVertical: 'top' }]} multiline value={text} onChangeText={setText} />
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>읽는 빠르기: {ttsRate.toFixed(1)}배</Text>
            <View style={{ width: 56 }}><Button title="−" kind="secondary" onPress={() => setTtsRate((r) => Math.max(0.5, Math.round((r - 0.1) * 10) / 10))} /></View>
            <View style={{ width: 56 }}><Button title="+" kind="secondary" onPress={() => setTtsRate((r) => Math.min(2, Math.round((r + 0.1) * 10) / 10))} /></View>
          </View>
          <Button title="내 목소리로 읽기" disabled={callWatch || registering || !ready || !text.trim() || Platform.OS !== 'android'} busy={busy === 'tts'}
            onPress={() => run('tts', async () => {
              const { synthesizeToFile } = require('./modules/phone-tts') as typeof import('./modules/phone-tts');
              const { wav, endings } = await renderReading(text.trim(), ttsRate, async part => {
                const uri = await synthesizeToFile(part, { rate: ttsRate });
                try { return await load16k(uri); }
                finally {
                  try { new File(uri).delete(); } catch { /* 합성이 완료된 임시 파일만 정리 */ }
                }
              });
              await convertAndSave(wav, 'tts', endings);
            })} />
          <Text style={styles.small}>{profile ? `내 목소리(높이 ${profile.pitchHz}Hz, 억양 폭, 음색)에 맞춰 읽어요.` : '위에서 녹음 파일로 등록하면 내 목소리에 맞춰 읽어요.'}</Text>
        </Card>

        <Card title="2. 녹음·음성 파일을 내 목소리로" hint="원래 말투와 억양은 그대로 두고 목소리만 바꿉니다.">
          <View style={styles.row}>
            <View style={{ flex: 1 }}><RecordButton onActiveChange={setRecording} disabled={callWatch || registering} label="녹음하기" onRecorded={async (f) => {
              setSource(f);
              // 내가 직접 녹음한 목소리라서, 평소 목소리 높이를 재 둡니다 (TTS 높이 맞추기용)
              if (engine) {
                try {
                  const p = await measureProfile(engine, await load16k(f.uri), profile);
                  if (p) { saveProfile(p); setProfile(p); }
                } catch { /* 못 재도 변환에는 문제없음 */ }
              }
            }} /></View>
            <View style={{ flex: 1 }}><Button title="파일 선택" disabled={registering} kind="secondary" onPress={async () => { const f = await pickAudio(); if (f) setSource(f); }} /></View>
          </View>
          {source ? <Text style={styles.small}>🎧 {source.name}</Text> : null}
          <Button title={busy === 'convert' && progress !== null ? `변환 중… ${Math.round(progress * 100)}%` : '내 목소리로 변환'}
            disabled={callWatch || registering || !ready || !source} busy={busy === 'convert' && progress === null}
            onPress={() => run('convert', async () => {
              await convertAndSave(await load16k(source!.uri), 'converted');
            })} />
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

        <Card title="3. 실시간 변환" hint={speakerMode
          ? '아래 ‘누르고 말하기’ 버튼을 누르고 있는 동안 말하고, 떼면 변환한 목소리가 스피커로 나옵니다.'
          : '이어폰으로 0.5~1초 뒤 변환된 목소리를 듣습니다. 이어폰이 없으면 스피커 모드를 켜세요.'}>
          <Text style={styles.small}>
            {realtime.status === 'live'
              ? speakerMode
                ? (realtime.playing ? '● 재생 중' : realtime.holding ? '● 말하는 중 (떼면 변환)' : '● 버튼을 누르고 말하세요')
                : `● 변환 중${realtime.lagMs !== null ? ` · 블록 처리 ${realtime.lagMs}ms (700ms보다 작아야 끊기지 않음)` : ''}`
              : realtime.status === 'starting' ? '시작하는 중…' : realtime.error ?? '대기 중'}
          </Text>
          {realtime.status === 'live' && speakerMode ? (
            <Pressable
              disabled={realtime.playing}
              onPressIn={realtime.pressTalk}
              onPressOut={realtime.releaseTalk}
              style={{
                height: 120, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
                backgroundColor: realtime.playing ? colors.border : realtime.holding ? colors.danger : colors.primary,
              }}>
              <Text style={{ color: '#fff', fontSize: 20, fontWeight: '700' }}>
                {realtime.playing ? '재생 중…' : realtime.holding ? '말하는 중 · 떼면 변환' : '누르고 말하기'}
              </Text>
            </Pressable>
          ) : null}
          {realtime.status === 'live' || realtime.status === 'starting'
            ? <Button title="실시간 변환 멈추기" kind="danger" onPress={realtime.stop} />
            : <Button title="실시간 변환 시작" disabled={callWatch || registering || !ready} onPress={() => realtime.start(engine!, semitones, indexRate, profile, speakerMode, tone, btMic)} />}
          <Button
            title={speakerMode ? '스피커 모드 켜짐 (누르고 말하기)' : '스피커 모드 꺼짐 (이어폰용)'}
            kind={speakerMode ? undefined : 'secondary'}
            onPress={() => setSpeakerMode((v) => !v)}
          />
          <Button
            title={btMic ? '블루투스 이어폰 마이크 쓰기: 켜짐' : '블루투스 이어폰 마이크 쓰기: 꺼짐 (폰 마이크)'}
            kind={btMic ? undefined : 'secondary'}
            disabled={realtime.status === 'live' || realtime.status === 'starting'}
            onPress={() => setBtMic((v) => !v)}
          />
          <Text style={styles.small}>블루투스 이어폰 마이크는 이어폰마다 음질이 달라요. 발음이 뭉개지면 끄세요. 실시간 변환과 인터넷 통화에 함께 적용돼요. 이어폰이 연결돼 있을 때만 쓰고, 없으면 폰 마이크로 받아요.</Text>
        </Card>
      </ScrollView>
    </SafeAreaView>
  );
}
