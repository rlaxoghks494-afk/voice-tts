import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { callLog } from './voice/callLog';
import { DEFAULT_CHOICE, NPU_ONLY, applyDevices, startDevices, type Choice, type Device, type Measured, type Stage } from './voice/device';
import type { VoiceEngine } from './voice/engine';
import { load16k } from './voice/load';
import { computeCrash, markCompute, openPart, registrationUri } from './voice/model';
import { Card, colors, styles } from './ui';

const STAGES: [Stage, string][] = [['vec', '말 분석'], ['voice', '목소리 만들기']];
/** 고를 수 있는 조합은 두 가지 (12-31 하린님) */
const CHOICES: Choice[] = [DEFAULT_CHOICE, NPU_ONLY];
const label = (c: Choice) => `말 분석 ${c.vec.toUpperCase()} + 목소리 ${c.voice.toUpperCase()}`;
const key = (c: Choice) => `${c.vec}/${c.voice}`;

/** 계산 방식 고르기. 고르면 바로 그곳에서 계산하고, 시간과 실제로 계산한 곳을 보여 줍니다.
 *  고른 것은 저장하지 않아서 앱을 다시 켜면 늘 기본(NPU + GPU)으로 시작합니다.
 *  CPU는 준비가 끝나기 전과 NPU도 안 될 때만 씁니다 (src/voice/device.ts).
 *  auto: 모델이 열리면 기본 조합을 뒤에서 켬 */
export function ComputeCard({ engine, disabled, auto, run }: {
  engine: VoiceEngine | null; disabled: boolean; auto: boolean; run: (fn: () => Promise<void>) => Promise<void>;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const [results, setResults] = useState<Measured[]>([]);
  const [again, setAgain] = useState(0);
  const onBroken = (stage: Stage, device: Device, why: string, next: 'npu' | 'cpu') => {
    callLog(`C ${stage} ${device} broken ${why} -> ${next}`);
    setBroken(`${stage === 'vec' ? '말 분석' : '목소리 만들기'}: ${device.toUpperCase()}가 도중에 멈춰서 ${next.toUpperCase()}로 계산하고 있어요. ${why}`);
  };
  const showMissing = (m: { device: Device; why: string } | null, now: Choice) => {
    if (!m) return;
    callLog(`C voice ${m.device} missing ${m.why}`);
    setBroken(m.device === 'gpu' ? `GPU를 켜지 못해서 ${label(now)}로 계산하고 있어요: ${m.why}` : `GPU가 느려질 때 쓸 NPU를 켜지 못했어요: ${m.why}`);
  };
  // 모델을 열면(앱을 켰을 때, 모델을 바꿨을 때) CPU로 바로 쓸 수 있게 두고, 뒤에서 기본 조합을 켜서 바꿔 끼움
  useEffect(() => {
    setChoice(null); setResults([]); setBroken(null);
    if (!engine || !auto) return;
    const crashed = computeCrash();
    if (crashed) {
      callLog(`C auto off, crashed while starting ${crashed}`);
      setBroken(`지난번에 "${crashed}"를 켜다가 앱이 꺼져서 CPU로 시작했어요. 아래에서 다시 눌러 켤 수 있어요.`);
      return;
    }
    let alive = true;
    void (async () => {
      const c = DEFAULT_CHOICE, t0 = Date.now();
      setWorking(label(c));
      try {
        callLog(`C ${key(c)} auto start`);
        markCompute(label(c));
        const r = await startDevices(engine, c, openPart, onBroken, () => alive);
        if (r) {
          callLog(`C ${key(r.choice)} auto on ms=${Date.now() - t0}`);
          if (alive) { setChoice(r.choice); showMissing(r.missing, r.choice); }
        }
      } catch (e: any) {
        const why = e?.message ?? String(e);
        callLog(`C ${key(c)} auto failed ${why}`);
        if (alive) setBroken(`GPU와 NPU를 켜지 못해서 CPU로 계산하고 있어요: ${why}`);
      } finally {
        try { markCompute(null); } catch { /* 다음에 CPU로 시작할 뿐 */ }
        if (alive) setWorking(null);
      }
    })();
    return () => { alive = false; setWorking(null); };
  }, [engine, auto, again]);

  const add = (m: Measured) => {
    const p = Object.entries(m.parts).map(([s, v]) => ` ${s}:match=${v!.match.toFixed(5)},speech=${v!.speech.toFixed(5)},there=${v!.there},cpu=${v!.cpu}`).join('');
    callLog(`C ${key(m.choice)} ms=${m.total} vec=${m.vec} voice=${m.voice}${p}${p ? ` src=${m.source}` : ''}`);
    setResults((r) => [...r.filter((x) => key(x.choice) !== key(m.choice)), m]);
  };
  const pick = (next: Choice) => run(async () => {
    if (!engine) return;
    setBroken(null);
    // 비교는 이 폰에 등록한 내 녹음의 말소리로 (폰 밖으로 나가지 않음). 없거나 못 읽으면 시험음
    const uri = registrationUri();
    const speech = uri ? await load16k(uri).catch(() => null) : null;
    try {
      setWorking(label(next));
      callLog(`C ${key(next)} start`); // 도중에 앱이 꺼지면 어느 방식이었는지 기록에 남게
      markCompute(label(next));
      const m = await applyDevices(engine, next, openPart, onBroken, speech);
      markCompute(null);
      add(m);
      setChoice(m.choice);
      showMissing(m.missing, m.choice);
    } catch (e: any) {
      const why = e?.message ?? String(e);
      callLog(`C ${key(next)} failed ${why}`);
      markCompute(null);
      setChoice(null);
      Alert.alert('켜지 못했어요', `${label(next)}\n\n${why}`);
      if (key(next) !== key(DEFAULT_CHOICE)) setAgain((n) => n + 1); // CPU로 두지 않고 기본 조합을 다시 켬
    } finally { setWorking(null); }
  });

  return (
    <Card title="계산 방식" help={'음높이, 닮은 정도, 음색 맞추기는 늘 CPU가 계산해요.\n\nNPU + GPU로 쓰다가 GPU가 느려지거나 멈추면 NPU + NPU로 저절로 바뀌고, 다음 통화나 실시간 변환부터 다시 GPU를 써요. CPU는 NPU도 안 될 때만 대신해요.\n\nNPU는 정해진 길이만 계산할 수 있어서 통화를 시작하고 처음 2초쯤은 CPU가 도와요. 글 읽기는 늘 CPU로 계산해요.\n\n앱을 켜면 준비가 끝날 때까지 CPU로 계산해요. NPU + NPU를 골라도 앱을 다시 켜면 기본으로 돌아가요.'}>
      {CHOICES.map((c) => {
        const on = !!choice && key(c) === key(choice);
        return (
          <Pressable key={key(c)} disabled={disabled || (on && !broken) || !!working} onPress={() => pick(c)}
            style={{ paddingVertical: 11, paddingHorizontal: 14, borderRadius: 10, backgroundColor: on ? colors.primary : colors.soft, opacity: disabled || working ? 0.4 : 1 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: on ? '#FFFFFF' : colors.text }}>{label(c)}{key(c) === key(DEFAULT_CHOICE) ? ' (기본)' : ''}</Text>
          </Pressable>
        );
      })}
      {working ? <Text style={styles.small}>{working} 켜는 중… 그동안은 CPU로 계산해요. (처음에는 오래 걸릴 수 있어요)</Text> : null}
      {broken ? <Text style={[styles.small, { color: colors.danger }]}>{broken}</Text> : null}
      {results.length ? <Text style={styles.small}>통화 한 조각(0.75초)을 만드는 시간. 짧을수록 빨라요.</Text> : null}
      {results.map((m) => (
        <View key={key(m.choice)}>
          <Text style={[styles.small, { color: colors.text, fontWeight: choice && key(m.choice) === key(choice) ? '700' : '400' }]}>
            {label(m.choice)}: {m.total}ms (말 분석 {m.vec}, 목소리 {m.voice})
          </Text>
          {Object.keys(m.parts).length ? <Text style={styles.small}>{'  '}{m.source === 'mine' ? '등록한 내 녹음의 말소리로 비교 (가장 나쁜 곳)' : '등록한 녹음이 없어서 시험음으로 비교'}</Text> : null}
          {STAGES.map(([stage, name]) => {
            const p = m.parts[stage];
            if (!p) return null;
            const d = m.choice[stage].toUpperCase();
            return (
              <Text key={stage} style={styles.small}>
                {'  '}{name}: {p.cpu ? `${d}에서 ${p.there}개, CPU로 넘어간 계산 ${p.cpu}개` : `무거운 부분 전부 ${d}에서 계산`} · CPU 결과와 소리 {(p.match * 100).toFixed(2)}%, 발음 {(p.speech * 100).toFixed(2)}% 일치
              </Text>
            );
          })}
        </View>
      ))}
    </Card>
  );
}
