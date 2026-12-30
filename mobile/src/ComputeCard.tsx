import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { callLog } from './voice/callLog';
import { CPU_ONLY, applyDevices, type Choice, type Measured, type Stage } from './voice/device';
import type { VoiceEngine } from './voice/engine';
import { load16k } from './voice/load';
import { openPart, registrationUri } from './voice/model';
import { Card, colors, styles } from './ui';

const STAGES: [Stage, string][] = [['vec', '말 분석'], ['voice', '목소리 만들기']];
/** 고를 수 있는 조합 (12-30 하린님). 첫 번째가 기본 */
const CHOICES: Choice[] = [
  CPU_ONLY,
  { vec: 'npu', voice: 'gpu' },
  { vec: 'cpu', voice: 'gpu' },
  { vec: 'npu', voice: 'cpu' },
  { vec: 'npu', voice: 'npu' },
];
const label = (c: Choice) => `말 분석 ${c.vec.toUpperCase()} + 목소리 ${c.voice.toUpperCase()}`;
const key = (c: Choice) => `${c.vec}/${c.voice}`;

/** 계산 방식 고르기 (시험용). 고르면 바로 그곳에서 계산하고, 시간과 실제로 계산한 곳을 보여 줍니다.
 *  저장하지 않아서 앱을 다시 켜면 늘 CPU로 시작합니다. */
export function ComputeCard({ engine, disabled, run }: {
  engine: VoiceEngine | null; disabled: boolean; run: (fn: () => Promise<void>) => Promise<void>;
}) {
  const [choice, setChoice] = useState<Choice>(CPU_ONLY);
  const [working, setWorking] = useState<string | null>(null);
  const [broken, setBroken] = useState<string | null>(null);
  const [results, setResults] = useState<Measured[]>([]);
  // 모델을 바꾸거나 다시 열면 CPU부터
  useEffect(() => { setChoice(CPU_ONLY); setResults([]); setBroken(null); }, [engine]);

  const add = (m: Measured) => {
    const p = Object.entries(m.parts).map(([s, v]) => ` ${s}:match=${v!.match.toFixed(5)},speech=${v!.speech.toFixed(5)},there=${v!.there},cpu=${v!.cpu}`).join('');
    callLog(`C ${key(m.choice)} ms=${m.total} vec=${m.vec} voice=${m.voice}${p}${p ? ` src=${m.source}` : ''}`);
    setResults((r) => [...r.filter((x) => key(x.choice) !== key(m.choice)), m]);
  };
  const pick = (next: Choice) => run(async () => {
    if (!engine) return;
    const measure = (c: Choice) => {
      setWorking(label(c));
      callLog(`C ${key(c)} start`); // 도중에 앱이 꺼지면 어느 방식이었는지 기록에 남게
      return applyDevices(engine, c, openPart, (s, why) => {
        callLog(`C ${key(c)} ${s} broken ${why}`);
        setBroken(`${s === 'vec' ? '말 분석' : '목소리 만들기'}이 도중에 멈춰서 CPU로 계산하고 있어요: ${why}`);
      }, speech);
    };
    setBroken(null);
    // 비교는 이 폰에 등록한 내 녹음의 말소리로 (폰 밖으로 나가지 않음). 없거나 못 읽으면 시험음
    const uri = registrationUri();
    const speech = uri ? await load16k(uri).catch(() => null) : null;
    try {
      if (!results.length && key(next) !== key(CPU_ONLY)) add(await measure(CPU_ONLY)); // 비교할 기준
      add(await measure(next));
      setChoice(next);
    } catch (e: any) {
      const why = e?.message ?? String(e);
      callLog(`C ${key(next)} failed ${why}`);
      setChoice(CPU_ONLY);
      Alert.alert('켜지 못해서 CPU로 되돌렸어요', `${label(next)}\n\n${why}`);
    } finally { setWorking(null); }
  });

  return (
    <Card title="계산 방식 (시험)" help={'음높이, 닮은 정도, 음색 맞추기는 늘 CPU가 계산해요.\n\nNPU는 16비트로 계산하고, 통화와 실시간 변환에서만 쓰여요. 글 읽기와 통화 시작 직후의 첫 조각들은 길이가 달라서 CPU가 계산해요.\n\n앱을 다시 켜면 CPU로 돌아가요.'}>
      {CHOICES.map((c) => {
        const on = key(c) === key(choice);
        return (
          <Pressable key={key(c)} disabled={disabled || on} onPress={() => pick(c)}
            style={{ paddingVertical: 11, paddingHorizontal: 14, borderRadius: 10, backgroundColor: on ? colors.primary : colors.soft, opacity: disabled ? 0.4 : 1 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: on ? '#FFFFFF' : colors.text }}>{label(c)}{c === CPU_ONLY ? ' (기본)' : ''}</Text>
          </Pressable>
        );
      })}
      {working ? <Text style={styles.small}>{working} 켜고 재는 중… (처음에는 오래 걸릴 수 있어요)</Text> : null}
      {broken ? <Text style={[styles.small, { color: colors.danger }]}>{broken}</Text> : null}
      {results.length ? <Text style={styles.small}>통화 한 조각(0.75초)을 만드는 시간. 짧을수록 빨라요.</Text> : null}
      {results.map((m) => (
        <View key={key(m.choice)}>
          <Text style={[styles.small, { color: colors.text, fontWeight: key(m.choice) === key(choice) ? '700' : '400' }]}>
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
