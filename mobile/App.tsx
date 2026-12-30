import { useAudioPlayer } from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Platform, Pressable, ToastAndroid, SafeAreaView, ScrollView, Share, StatusBar as RNStatusBar, Text, TextInput, View } from 'react-native';
import { File as LogFile, Paths as LogPaths } from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { callLog, callLogText, loadCallLog, setAppStateGetter, setCallLogSaver, setPerfGetter } from './src/voice/callLog';

import { CallCard } from './src/CallCard';
import { checkLastExit, loadPrefs, recordJsErrors, savePrefs } from './src/prefs';
import { autoSave, cleanupOldTtsOnce, pickSaveDir, saveDirLabel } from './src/ttsSave';

recordJsErrors();
import { AudioFile } from './src/Recorder';
import { installSelftestModels, runSelftest, SELFTEST } from './src/selftest';
import { applyTheme, Button, Card, colors, MicIcon, MoonIcon, StepButton, styles, SunIcon, Toggle } from './src/ui';
import { ModelRow } from './src/ModelRow';
import { SR_16K } from './src/voice/dsp';
import { DEFAULT_INDEX_RATE, type VoiceEngine } from './src/voice/engine';
import { DEFAULT_TONE, type Tone } from './src/voice/timbre';
import { clearCrashMarker, crashedWhileLoading, hasModel, importModelFiles, loadEngine, loadProfile, saveProfile, saveMineFrom, saveRegistration, registrationUri, clearRegistration, clearMine, setPitchModel, withPitchReader, activeModelId, deleteModel, listModels, setActiveModel, setModelName, setModelPhoto } from './src/voice/model';
import { convertToFile } from './src/voice/pipeline';
import { measureOutBands, profileFromFile } from './src/voice/profile';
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

// 통화 기록을 앱 폴더에 보관 (앱을 다시 켜도 마지막 통화 기록을 보낼 수 있게)
const callLogFile = () => new LogFile(LogPaths.document, 'call-log.txt');
try { const f = callLogFile(); if (f.exists) loadCallLog(f.textSync()); } catch { /* 없으면 새로 */ }
setAppStateGetter(() => String(AppState.currentState));
setPerfGetter(() => requireOptionalNativeModule<{ perfInfo(): string }>('CallVoice')?.perfInfo() ?? '');
setCallLogSaver((text) => { const f = callLogFile(); f.create({ overwrite: true }); f.write(text); });

export default function App() {
  const [engine, setEngine] = useState<VoiceEngine | null>(null);
  const [models, setModels] = useState(() => listModels());
  const [activeId, setActiveId] = useState(() => activeModelId());
  const refreshModels = () => { setModels(listModels()); setActiveId(activeModelId()); };
  /** 고른 모델의 조절값으로 바꿉니다 (모델마다 따로, 12-30). 따로 저장된 게 없으면 예전 공용 값 그대로 */
  const applyModelSettings = (id: string) => {
    const p = loadPrefs();
    const m = p.perModel?.[id] ?? { semitones: p.semitones, indexRate: p.indexRate, tone: p.tone };
    setSemitones(m.semitones ?? 0);
    setIndexRate(m.indexRate ?? DEFAULT_INDEX_RATE);
    setTone({ ...DEFAULT_TONE, ...((m.tone as Partial<Tone>) ?? {}), steady: true });
  };
  /** 모델 프로필 사진 고르기 (폰의 앨범, 권한 필요 없음). 앱 폴더에 복사해 둠 */
  const pickModelPhoto = async (id: string) => {
    // 길게 누르면 폰의 앨범이 열림 (12-30 하린님). 앨범을 못 열면 예전처럼 파일 고르기
    let uri: string | null = null;
    try {
      const api = requireOptionalNativeModule<{ pickPhoto(): Promise<string | null> }>('CallVoice');
      if (!api) throw new Error('no native');
      uri = await api.pickPhoto();
      if (!uri) return; // 취소
    } catch {
      const res = await DocumentPicker.getDocumentAsync({ type: 'image/*', copyToCacheDirectory: true });
      if (res.canceled || !res.assets[0]) return;
      uri = res.assets[0].uri;
    }
    try { setModelPhoto(id, uri); refreshModels(); }
    catch (e: any) { Alert.alert('사진을 넣지 못했어요', e?.message ?? String(e)); }
  };
  const [modelState, setModelState] = useState<'none' | 'loaded-not-open' | 'loading' | 'ready' | 'error'>(hasModel() ? 'loaded-not-open' : 'none');
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [prefs] = useState(loadPrefs);
  useEffect(() => { cleanupOldTtsOnce(); }, []);
  const [saveLabel, setSaveLabel] = useState(saveDirLabel);
  // 다크 모드: 첫 화면 그리기 전에 색을 맞춤. 바꿔도 변환·통화는 다시 시작하지 않고 색만 바뀜
  const [dark, setDark] = useState(() => { const d = !!prefs.dark; applyTheme(d); return d; });
  const setDarkMode = (d: boolean) => { applyTheme(d); setDark(d); savePrefs({ dark: d }); };
  const startSet = prefs.perModel?.[activeModelId()] ?? { semitones: prefs.semitones, indexRate: prefs.indexRate, tone: prefs.tone };
  const [semitones, setSemitones] = useState(startSet.semitones ?? 0);
  const [indexRate, setIndexRate] = useState(startSet.indexRate ?? DEFAULT_INDEX_RATE);
  // 떨림 줄이기는 켜짐 고정 (메뉴 삭제, 12-29 하린님). 저장된 값이 꺼짐이어도 켬
  const [tone, setTone] = useState<Tone>(() => ({ ...DEFAULT_TONE, ...((startSet.tone as Partial<Tone>) ?? {}), steady: true }));
  const [ttsRate, setTtsRate] = useState(prefs.ttsRate ?? 1);
  const [btMic, setBtMic] = useState(prefs.btMic ?? false);
  const [monitor, setMonitor] = useState(prefs.monitor ?? false);
  const [ambientGate, setAmbientGate] = useState(prefs.ambientGate ?? false);
  const [profile, setProfile] = useState(() => { try { return loadProfile(); } catch { return null; } });

  const [callWatch, setCallWatch] = useState(false);
  // 통화가 시작되면 앱의 실시간 변환은 멈춥니다 (마이크와 변환 엔진을 통화에 넘김)
  useEffect(() => { if (callWatch) void realtimeStopRef.current?.(); }, [callWatch]);
  const realtimeStopRef = useRef<(() => Promise<void>) | null>(null);
  const [text, setText] = useState(prefs.text ?? '안녕하세요, 제 목소리로 읽어 주는 TTS입니다.');
  useEffect(() => { savePrefs({ ttsRate, text, btMic, monitor }); }, [ttsRate, text, btMic, monitor]);
  // 조절값은 지금 고른 모델 것으로 저장 (모델마다 따로)
  useEffect(() => {
    const per = { ...(loadPrefs().perModel ?? {}) };
    per[activeId] = { semitones, indexRate, tone };
    savePrefs({ perModel: per });
  }, [activeId, semitones, indexRate, tone]);
  const [resultUri, setResultUri] = useState<string | null>(null);
  const player = useAudioPlayer(resultUri ? { uri: resultUri } : null);
  const realtime = useRealtime();
  realtimeStopRef.current = realtime.stop;
  const { setParams } = realtime;

  const openModel = useCallback(async () => {
    setModelState('loading');
    try {
      // 빠른 계산(XNNPACK)은 뺐어요: 늘 기본 계산 (12-29 하린님: 이것 때문에 느렸음). 1.0.6~1.0.13은 켜짐 고정이었음
      setPitchModel('fcpe'); // 음높이 읽기는 FCPE로 고정 (12-29 하린님: 상관없어서 켜기 고정, 메뉴 삭제)
      // 다시 열 때는 예전 모델을 먼저 닫아 메모리가 두 배로 쌓이지 않게 합니다
      setEngine((old) => { old?.close(); return null; });
      const e = await loadEngine();
      // 등록값을 다른 방식(예전 버전, 다른 음높이 읽기)으로 쟀으면 보관한 등록 녹음으로 다시 잽니다.
      // 업데이트 뒤 목소리가 이상해지고 다시 등록해야 돌아오던 문제
      const reg = registrationUri();
      const old = loadProfile();
      if (reg && old && old.by !== e.measureTag) {
        try {
          const samples = await load16k(reg);
          const p = await profileFromFile(e, samples);
          // 말소리 조각은 음높이 읽기와 상관없어서 다시 만들지 않음 (오래 걸렸음, 12-29)
          if (p) { p.by = e.measureTag; saveProfile(p); setProfile(p); }
        } catch { /* 못 재면 예전 등록값 그대로 */ }
      }
      // 모델이 안 열린 채로 새로 등록했으면 이제 그 녹음으로 말소리 조각을 만듦
      const cur = loadProfile();
      if (reg && cur?.mineLater) {
        try {
          await saveMineFrom(e, await load16k(reg));
          delete cur.mineLater; saveProfile(cur); setProfile(cur);
        } catch { /* 다음에 열 때 다시 */ }
      }
      // 음색 맞추기 고정값이 없으면 등록 녹음으로 한 번 잼 (실시간·통화에서 그대로 씀)
      const withOut = loadProfile();
      if (reg && withOut && !withOut.outBands?.length) {
        try {
          const ob = await measureOutBands(e, await load16k(reg), withOut);
          if (ob) { withOut.outBands = ob; saveProfile(withOut); setProfile(withOut); }
        } catch { /* 못 재면 예전처럼 조각마다 맞춤 */ }
      }
      setEngine(e);
      setModelState('ready');
      if (SELFTEST) { console.log('SELFTEST loaded'); await runSelftest(e, refreshModels, setDarkMode); }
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
    // 등록 녹음을 보관해 두고, 지금 엔진과 같은 방식으로 쟀는지 표시합니다.
    // (업데이트하거나 음높이 읽기가 바뀌면 모델을 열 때 자동으로 다시 재서, 다시 등록하지 않아도 되게)
    saveRegistration(samples);
    if (ready && engine) next.by = engine.measureTag;
    // 음색 맞추기 고정값: 모델이 열려 있으면 지금 재고, 아니면 다음에 모델을 열 때 잼
    if (ready && engine) { try { const ob = await measureOutBands(engine, samples, next); if (ob) next.outBands = ob; } catch {} }
    saveProfile(next);
    setProfile(next);
    // 모델이 열려 있으면 녹음의 말소리 조각도 저장해서 변환 때 학습 조각과 같이 섞습니다
    let speech = false;
    if (ready && engine) { try { speech = await saveMineFrom(engine, samples); } catch { /* 못 해도 등록은 됨 */ } }
    // 새 조각을 못 만들었으면 예전 녹음 조각은 지움 (새 녹음으로 완전히 바뀌게). 모델이 안 열려 있었으면 다음에 열 때 만듦
    if (!speech) {
      clearMine();
      engine?.setMine(null);
      if (!ready) { next.mineLater = true; saveProfile(next); }
    }
    Alert.alert('내 목소리 등록 완료', `${file.name}의 음높이(${next.pitchHz}Hz), 억양 폭, 음색${speech ? ', 말소리 조각' : ''}을 저장했어요.${!speech && !ready ? ' 모델을 연 뒤 다시 등록하면 말소리 조각도 같이 써서 더 닮아져요.' : ''}`);
  });
  // 실시간 도중에 조절해도 바로 반영
  useEffect(() => { setParams(semitones, indexRate, profile, tone, ambientGate); }, [setParams, semitones, indexRate, profile, tone, ambientGate]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.bg, paddingTop: Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 0 : 0 }}>
      {/* 화면 맨 위 상태 표시줄(시계) 높이만큼만 내림: 제목이 시계에 붙고, 내린 글이 시계 밑으로 들어가던 것 (12-29 하린님) */}
      <StatusBar style={dark ? 'light' : 'dark'} />
      <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 0, gap: 14, paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <MicIcon size={26} color={colors.text} />
          <Text style={{ fontSize: 26, fontWeight: '800', color: colors.text }}>음성 TTS</Text>
          {/* 제목 줄 오른쪽 끝: 지금 모드를 보여 줌. 밝을 땐 해, 어두울 땐 달. 누르면 번갈아 바뀜. 제목보다 작게, 누르는 자리는 넓게 */}
          <View style={{ flex: 1 }} />
          <Pressable onPress={() => setDarkMode(!dark)} hitSlop={12} style={{ width: 44, height: 44, alignItems: 'flex-end', justifyContent: 'center' }}>
            {dark ? <MoonIcon size={20} color={colors.text} bg={colors.bg} /> : <SunIcon size={20} color={colors.text} />}
          </Pressable>
        </View>
        {/* 버전 글씨는 맨 아래로 옮김 (12-30 하린님). 제목과 첫 카드 사이 간격은 그대로 두려고 같은 높이의 빈자리 */}
        <View style={{ height: 17 }} />

        <Card title="내 목소리 모델"
          help={'드라이브 voice-tts/model 에서 voice.onnx, contentvec.onnx, index.onnx 를 골라 주세요. voice.onnx를 넣을 때마다 새 모델로 따로 저장돼서, 여러 모델을 넣고 골라 쓸 수 있어요. contentvec.onnx는 한 번만 넣으면 모든 모델이 같이 써요.\n\n' +
            '음높이 조절: 남자↔여자 목소리를 바꿀 때 ±12 정도\n' +
            '억양 크기: 낮추면 차분하고 밋밋하게, 높이면 오르내림이 크게\n' +
            '목소리 밝기: 낮추면 굵고 따뜻하게, 높이면 맑고 또렷하게\n' +
            '닮은 정도(인덱스): 높일수록 내 녹음에 가깝게, 너무 높으면 발음이 뭉개질 수 있어요\n\n' +
            '모델 사진이나 이름을 길게 누르면 바꿀 수 있고, "녹음 파일로 내 목소리 등록"을 길게 누르면 등록한 녹음을 지울 수 있어요.'}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={[styles.small, { flex: 1 }]} numberOfLines={modelState === 'ready' ? 1 : undefined}>
              {modelState === 'ready' ? `● 준비됨: ${models.find((m) => m.id === activeId)?.name ?? engine?.meta.name} (${engine!.sr / 1000}kHz)` : modelState === 'loading' ? '불러오는 중…' : modelState === 'error' ? '○ 불러오기 실패' : modelState === 'loaded-not-open' ? '✓ 모델 파일이 들어 있어요. 아래 "모델 열기"를 눌러 주세요.' : '○ 아직 모델이 없습니다'}
            </Text>
            {profile && modelState === 'ready' ? <Text style={styles.small}>녹음파일: 음높이 {profile.pitchHz}Hz</Text> : null}
          </View>
          {models.length ? (
            <ModelRow models={models} activeId={activeId}
              disabled={registering || callWatch || modelState === 'loading' || realtime.status === 'live' || realtime.status === 'starting'}
              onSelect={(id) => { if (id === activeId && ready) return; setActiveModel(id); refreshModels(); applyModelSettings(id); setProfile(loadProfile()); openModel(); }}
              onPickPhoto={pickModelPhoto}
              onRename={(id, name) => { setModelName(id, name); refreshModels(); }} />
          ) : null}
          {/* 모델이 하나뿐이어도(처음 넣은 기본 모델 포함) 지울 수 있게 */}
          {models.length ? (
              <Button title="지금 모델 지우기" kind="danger" disabled={registering || callWatch || modelState === 'loading' || realtime.status === 'live'}
                onPress={() => Alert.alert('모델 지우기', `"${models.find((m) => m.id === activeId)?.name}" 모델을 지울까요? 이 모델에 등록한 녹음도 같이 지워져요.`, [
                  { text: '취소', style: 'cancel' },
                  { text: '지우기', style: 'destructive', onPress: () => { setEngine((old) => { old?.close(); return null; }); deleteModel(activeId); { const p = loadPrefs(); const per = { ...(p.perModel ?? {}) }; delete per[activeId]; savePrefs({ perModel: per }); } refreshModels(); applyModelSettings(activeModelId()); setProfile(loadProfile()); setModelState(hasModel() ? 'loaded-not-open' : 'none'); } },
                ])} />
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
              setProfile(loadProfile()); // 새 모델은 아직 등록 전 (등록은 모델마다 따로)
              { // 새로 넣은 모델은 조절값도 처음 값으로 (모델마다 따로)
                const nid = activeModelId(), p = loadPrefs();
                if (nid !== activeId && !p.perModel?.[nid]) {
                  savePrefs({ perModel: { ...(p.perModel ?? {}), [nid]: { semitones: 0, indexRate: DEFAULT_INDEX_RATE, tone: DEFAULT_TONE } } });
                }
                applyModelSettings(nid);
              }
              setModelState(hasModel() ? 'loaded-not-open' : 'none');
              if (missing.length) { Alert.alert('파일이 빠졌어요', `다음 파일도 함께 골라 주세요:\n${missing.join('\n')}`); return; }
              setEngine((old) => { old?.close(); return null; });
              // 새 모델: 프로필 사진을 한 번 물어봄 (건너뛰어도 됨). 이름·사진은 나중에 길게 눌러 바꿀 수 있어요
              const added = activeModelId();
              Alert.alert('새 모델 사진', '동그란 프로필 사진을 넣을까요? 나중에 사진을 길게 눌러도 바꿀 수 있어요.', [
                { text: '건너뛰기', style: 'cancel' },
                { text: '사진 고르기', onPress: () => { void pickModelPhoto(added); } },
              ]);
              // 넣은 모델을 바로 엽니다 ("모델 열기"를 따로 눌러야 해서 통화 팝업 켜기가 막혀 있었음)
              await openModel();
            }} />
          {(modelState === 'loaded-not-open' || modelState === 'error') && hasModel() && (
            <Button title="모델 열기" disabled={registering} onPress={openModel} />
          )}
          <Button title="녹음 파일로 내 목소리 등록" sub={profile ? '등록됨' : ''} kind="secondary" busy={registering}
            disabled={callWatch || !!busy || modelState === 'loading' || realtime.status === 'live' || realtime.status === 'starting'}
            onPress={registerFile}
            onLongPress={() => {
              // 길게 누르면 이 모델의 등록 녹음 지우기 (12-30 하린님). 등록이 없으면 아무것도 안 함
              if (!profile && !registrationUri()) return;
              const name = models.find((m) => m.id === activeId)?.name ?? '이 모델';
              Alert.alert('녹음 파일 삭제', `${name}에 등록한 녹음 파일을 삭제할까요?`, [
                { text: '아니오', style: 'cancel' },
                { text: '예', style: 'destructive', onPress: () => {
                  clearRegistration();
                  engine?.setMine(null);
                  setProfile(null);
                } },
              ], { cancelable: true });
            }} />
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>음높이 조절: {semitones > 0 ? `+${semitones}` : semitones} 반음</Text>
            <StepButton title="−" onPress={() => setSemitones((s) => Math.max(-12, s - 1))} />
            <StepButton title="+" onPress={() => setSemitones((s) => Math.min(12, s + 1))} />
          </View>
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>억양 크기: {Math.round(tone.expression * 100)}%</Text>
            <StepButton title="−" onPress={() => setTone((t) => ({ ...t, expression: Math.max(0.5, Math.round((t.expression - 0.1) * 10) / 10) }))} />
            <StepButton title="+" onPress={() => setTone((t) => ({ ...t, expression: Math.min(1.5, Math.round((t.expression + 0.1) * 10) / 10) }))} />
          </View>
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>목소리 밝기: {tone.brightness > 0 ? `+${tone.brightness}` : tone.brightness}</Text>
            <StepButton title="−" onPress={() => setTone((t) => ({ ...t, brightness: Math.max(-6, t.brightness - 1) }))} />
            <StepButton title="+" onPress={() => setTone((t) => ({ ...t, brightness: Math.min(6, t.brightness + 1) }))} />
          </View>
          {ready && (engine!.hasIndex ? (
            <View style={[styles.row, { alignItems: 'center' }]}>
              <Text style={[styles.small, { flex: 1 }]}>닮은 정도(인덱스): {Math.round(indexRate * 100)}%</Text>
              <StepButton title="−" onPress={() => setIndexRate((r) => Math.max(0, Math.round((r - 0.1) * 10) / 10))} />
              <StepButton title="+" onPress={() => setIndexRate((r) => Math.min(1, Math.round((r + 0.1) * 10) / 10))} />
            </View>
          ) : (
            <Text style={styles.small}>index.onnx가 없어요. Colab 4번으로 만든 index.onnx를 넣으면 목소리가 더 닮아요.</Text>
          ))}
        </Card>

        <CallCard btMic={btMic} monitor={monitor} setMonitor={setMonitor} settings={{ engine: ready ? engine : null, profile, tone, indexRate, semitones, ambientGate, chunk: 75 }}
          ambientGate={ambientGate} setAmbientGate={(on) => { setAmbientGate(on); savePrefs({ ambientGate: on }); }}
          blocked={!!busy || realtime.status === 'live' || realtime.status === 'starting'}
          onActive={setCallWatch} />

        <Card title="1. 글자를 내 목소리로 (TTS)" hint="폰에 들어 있는 한국어 TTS로 먼저 읽은 뒤, 그 소리를 내 목소리로 바꿉니다.">
          <TextInput style={[styles.input, { minHeight: 90, textAlignVertical: 'top' }]} multiline value={text} onChangeText={setText} />
          <View style={[styles.row, { alignItems: 'center' }]}>
            <Text style={[styles.small, { flex: 1 }]}>읽는 빠르기: {ttsRate.toFixed(1)}배</Text>
            <StepButton title="−" onPress={() => setTtsRate((r) => Math.max(0.5, Math.round((r - 0.1) * 10) / 10))} />
            <StepButton title="+" onPress={() => setTtsRate((r) => Math.min(2, Math.round((r + 0.1) * 10) / 10))} />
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
              callLog(`TTS voice=${(require('./modules/phone-tts') as typeof import('./modules/phone-tts')).voiceName()}`);
              await convertAndSave(wav, 'tts', endings);
            })} />
          {/* 결과 창을 없애고 다시 듣기·멈추기를 읽기 버튼 바로 밑으로 (12-30 하린님). 들을 게 없으면 흐리게 */}
          <View style={styles.row}>
            <View style={{ flex: 1 }}><Button title="다시 듣기" kind="secondary" disabled={!resultUri} onPress={() => { player.seekTo(0); player.play(); }} /></View>
            <View style={{ flex: 1 }}><Button title="멈추기" kind="secondary" disabled={!resultUri} onPress={() => player.pause()} /></View>
          </View>
          {/* 왼쪽 "저장"을 누를 때만 저장 위치에 새 파일로 저장 (자동 저장·저장 알림 없음, 12-30 하린님).
              오른쪽 저장 위치는 길게 누르면 폴더 고르기 (다시 켜도 기억). 둘 다 같은 크기 */}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Pressable disabled={!resultUri || Platform.OS !== 'android'} hitSlop={10}
              onPress={() => { if (resultUri) autoSave(resultUri).then((msg) => { if (msg.includes('못해서')) ToastAndroid.show(msg, ToastAndroid.LONG); })
                .catch((e: any) => Alert.alert('저장하지 못했어요', e?.message ?? String(e))); }}>
              <Text style={[styles.small, { color: resultUri ? colors.accent : colors.sub, opacity: resultUri ? 1 : 0.5 }]}>저장</Text>
            </Pressable>
            <Pressable onLongPress={async () => { const n = await pickSaveDir(); if (n) setSaveLabel(saveDirLabel()); }} hitSlop={8}>
              <Text style={[styles.small, { textAlign: 'right' }]}>저장 위치: {saveLabel}</Text>
            </Pressable>
          </View>
          <Text style={styles.small}>{profile ? `내 목소리(높이 ${profile.pitchHz}Hz, 억양 폭, 음색)에 맞춰 읽어요.` : '위에서 녹음 파일로 등록하면 내 목소리에 맞춰 읽어요.'}</Text>
        </Card>

        <Card title="2. 실시간 변환" help={'블루투스 이어폰 마이크 쓰기: 블루투스 이어폰 마이크는 이어폰마다 음질이 달라요. 발음이 뭉개지면 끄세요. 실시간 변환과 인터넷 통화에 함께 적용돼요. 이어폰이 연결돼 있을 때만 쓰고, 없으면 폰 마이크로 받아요.'}>
          <Text style={styles.small}>
            {realtime.status === 'live'
              ? `● 변환 중${realtime.lagMs !== null ? ` · 블록 처리 ${realtime.lagMs}ms (700ms보다 작아야 끊기지 않음)` : ''}`
              : realtime.status === 'starting' ? '시작하는 중…' : realtime.error ?? '대기 중'}
          </Text>
          {realtime.status === 'live' || realtime.status === 'starting'
            ? <Button title="실시간 변환 멈추기" kind="danger" onPress={realtime.stop} />
            : <Button title="실시간 변환 시작" disabled={callWatch || registering || !ready} onPress={() => realtime.start(engine!, semitones, indexRate, profile, tone, btMic, ambientGate)} />}
          {/* 언제든 켜고 끌 수 있음. 켜도 블루투스 이어폰이 연결돼 있을 때만 그 마이크를 씀 (12-30 하린님) */}
          <Toggle label="블루투스 이어폰 마이크 쓰기"
            sub={realtime.mic ? `지금: ${realtime.mic === 'earphone' ? '이어폰 마이크' : '폰 마이크'}` : undefined} value={btMic}
            onChange={(on) => { setBtMic(on); realtime.setBtMic(on); }} />
        </Card>
        {/* 버전 글씨: 맨 아래 가운데, 마지막 카드와 띄움. 길게 누르면 통화 기록(계산 시간·건너뛴 조각, 소리 없음)을 보낼 수 있어요 */}
        <Text style={[styles.small, { textAlign: 'center', marginTop: 10 }]} onLongPress={() => { void Share.share({ message: callLogText().split('\n').slice(-600).join('\n') || '통화 기록 없음' }); }}>버전 {process.env.EXPO_PUBLIC_BUILD ?? '개발용'}</Text>
      </ScrollView>
    </SafeAreaView>
  );
}
