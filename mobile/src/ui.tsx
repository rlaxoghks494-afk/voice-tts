import { ReactNode, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

// 밝은 화면 / 어두운 화면 색 (다크 모드, 12-30 하린님). colors와 styles는 바꿀 때 그 자리에서 바뀝니다
const LIGHT = { bg: '#F5F6FA', card: '#FFFFFF', text: '#1B1D29', sub: '#6B7080', primary: '#4F46E5', danger: '#DC2626', border: '#E3E5EC',
  soft: '#EEF0F6', box: '#F1F1F7', input: '#FAFBFD', accent: '#4F46E5', track: '#C5C8D2', help: '#6B6B80', popup: 'rgba(20,20,32,0.7)' };
const DARK = { bg: '#12121C', card: '#1E1E2C', text: '#F0F0F7', sub: '#A5A5B8', primary: '#4F46E5', danger: '#DC2626', border: '#2E2E40',
  soft: '#2C2C3E', box: '#272738', input: '#181826', accent: '#A39EFF', track: '#4A4A5E', help: '#A5A5B8', popup: 'rgba(72,72,102,0.86)' };
export const colors = { ...LIGHT };
export function applyTheme(dark: boolean) {
  Object.assign(colors, dark ? DARK : LIGHT);
  Object.assign(styles, makeStyles());
}

export function Card({ title, hint, help, helpWarn, children }: { title: string; hint?: string; help?: string; helpWarn?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.card}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
        <Text style={styles.title}>{title}</Text>
        {help ? (
          // 제목 오른쪽 위 작은 물음표 (누르면 설명 팝업, 12-30 하린님). 누르는 자리는 물음표보다 넓게
          <Pressable onPress={() => setOpen(true)} hitSlop={14} style={{ marginLeft: 3, marginTop: -2 }}>
            <Text style={{ fontSize: 12, fontWeight: '400', color: colors.help, opacity: 0.6 }}>?</Text>
          </Pressable>
        ) : null}
      </View>
      {help ? (
        <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
          {/* 화면 어디를 눌러도 닫힘 (팝업 위 포함, 밑의 버튼은 안 눌림). 글이 길면 스크롤은 닫히지 않음 */}
          <Pressable style={{ flex: 1, justifyContent: 'center', padding: 24 }} onPress={() => setOpen(false)}>
            <View style={{ backgroundColor: colors.popup, borderRadius: 16, padding: 18, maxHeight: '80%' }}>
              <ScrollView>
                <Pressable onPress={() => setOpen(false)}>
                  {helpWarn ? <Text style={{ fontSize: 14, lineHeight: 21, color: '#FF9A9A', marginBottom: 10 }}>{helpWarn}</Text> : null}
                  <Text style={{ fontSize: 14, lineHeight: 21, color: '#FFFFFF' }}>{help}</Text>
                </Pressable>
              </ScrollView>
            </View>
          </Pressable>
        </Modal>
      ) : null}
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      <View style={{ gap: 10, marginTop: 10 }}>{children}</View>
    </View>
  );
}

export function Button({ title, sub, onPress, onLongPress, kind = 'primary', disabled, busy }: {
  title: string; sub?: string; onPress: () => void; onLongPress?: () => void; kind?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; busy?: boolean;
}) {
  const bg = kind === 'primary' ? colors.primary : kind === 'danger' ? colors.danger : colors.soft;
  const fg = kind === 'secondary' ? colors.text : '#FFFFFF';
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} disabled={disabled || busy} style={({ pressed }) => [styles.button, sub !== undefined && { minHeight: 64, justifyContent: 'center' }, { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 }]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[styles.buttonText, { color: fg }]}>{title}</Text>}
      {sub && !busy ? <Text style={{ fontSize: 12, color: kind === 'secondary' ? colors.sub : '#FFFFFFCC', marginTop: 2 }}>{sub}</Text> : null}
    </Pressable>
  );
}

const makeStyles = () => StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: colors.border },
  title: { fontSize: 18, fontWeight: '700', color: colors.text },
  hint: { fontSize: 13, color: colors.sub, marginTop: 4, lineHeight: 19 },
  button: { borderRadius: 12, paddingVertical: 13, alignItems: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, fontSize: 15, color: colors.text, backgroundColor: colors.input },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: { borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1 },
  small: { fontSize: 13, color: colors.sub },
});
export const styles = makeStyles();

/** 제목 옆 마이크 그림 (선 그림, 5번). 24칸 그림을 size 크기로 그립니다 (그림 라이브러리 없이 View로) */
export function MicIcon({ size, color }: { size: number; color: string }) {
  const u = size / 24;
  const w = 2 * u; // 선 굵기
  return (
    <View style={{ width: size, height: size }}>
      {/* 마이크 머리: 가로 6, 세로 12, 둥근 모서리 */}
      <View style={{ position: 'absolute', left: 9 * u - w / 2, top: 2 * u - w / 2, width: 6 * u + w, height: 12 * u + w, borderWidth: w, borderColor: color, borderRadius: 3 * u + w / 2 }} />
      {/* 받침 반원: 가운데 (12,11), 반지름 7, 아래쪽 절반만 */}
      <View style={{ position: 'absolute', left: 5 * u - w / 2, top: 10.5 * u, width: 14 * u + w, height: 8 * u, overflow: 'hidden' }}>
        <View style={{ position: 'absolute', left: 0, top: -6.5 * u - w / 2, width: 14 * u + w, height: 14 * u + w, borderWidth: w, borderColor: color, borderRadius: 7 * u + w / 2 }} />
      </View>
      {/* 기둥과 발 */}
      <View style={{ position: 'absolute', left: 12 * u - w / 2, top: 18 * u, width: w, height: 4 * u, backgroundColor: color }} />
      <View style={{ position: 'absolute', left: 8.5 * u - w / 2, top: 22 * u - w / 2, width: 7 * u + w, height: w, backgroundColor: color, borderRadius: w / 2 }} />
    </View>
  );
}

/** 켜고 끄는 옵션 한 줄: 왼쪽 이름, 오른쪽 스위치 + ON/OFF (폰 설정처럼, 12-30 하린님). 줄 전체를 눌러도 바뀜 */
export function Toggle({ label, sub, value, onChange, disabled }: {
  label: string; sub?: string; value: boolean; onChange: (on: boolean) => void; disabled?: boolean;
}) {
  return (
    <Pressable onPress={() => onChange(!value)} disabled={disabled}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', backgroundColor: colors.soft, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 14, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 })}>
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>{label}</Text>
        {sub ? <Text style={{ fontSize: 12, color: colors.sub, marginTop: 2 }}>{sub}</Text> : null}
      </View>
      <Text style={{ fontSize: 13, fontWeight: '700', color: value ? colors.accent : colors.sub, marginRight: 8 }}>{value ? 'ON' : 'OFF'}</Text>
      <View style={{ width: 46, height: 28, borderRadius: 14, padding: 3, backgroundColor: value ? colors.primary : colors.track, alignItems: value ? 'flex-end' : 'flex-start' }}>
        <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: '#FFFFFF' }} />
      </View>
    </Pressable>
  );
}

/** 달 (선 그림): 어두운 화면일 때 보임. 동그라미 테두리에서 오른쪽 위를 배경색 원(테두리 있음)으로 파냄 = 초승달 */
export function MoonIcon({ size, color, bg }: { size: number; color: string; bg: string }) {
  const w = Math.max(1.5, size / 12);
  const d = size * 0.84, b = d * 0.78;
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      {/* 둥근 틀(테두리 없음)로 잘라야 파낸 원의 바깥쪽 선이 안 보임. 틀 안에 동그라미 선 → 그 위에 파낸 원 */}
      <View style={{ width: d, height: d, borderRadius: d / 2, overflow: 'hidden' }}>
        <View style={{ position: 'absolute', left: 0, top: 0, width: d, height: d, borderRadius: d / 2, borderWidth: w, borderColor: color }} />
        <View style={{ position: 'absolute', left: d * 0.34, top: -d * 0.2, width: b, height: b, borderRadius: b / 2, backgroundColor: bg, borderWidth: w, borderColor: color }} />
      </View>
    </View>
  );
}

/** 해 (선 그림): 밝은 화면일 때 보임. 가운데 원 + 짧은 선 8개 */
export function SunIcon({ size, color }: { size: number; color: string }) {
  const w = Math.max(1.5, size / 12);
  const c = size / 2, r = size * 0.2;
  return (
    <View style={{ width: size, height: size }}>
      <View style={{ position: 'absolute', left: c - r, top: c - r, width: 2 * r, height: 2 * r, borderRadius: r, borderWidth: w, borderColor: color }} />
      {Array.from({ length: 8 }, (_, i) => (
        <View key={i} style={{ position: 'absolute', left: c - w / 2, top: c - w / 2, width: w, height: w,
          transform: [{ rotate: `${i * 45}deg` }, { translateY: -size * 0.4 }] }}>
          <View style={{ position: 'absolute', left: 0, top: -size * 0.06, width: w, height: size * 0.13, borderRadius: w, backgroundColor: color }} />
        </View>
      ))}
    </View>
  );
}

/** 조절값 옆 + / − (작고 반투명한 상자, 누르는 자리는 넓게, 12-30 하린님) */
export function StepButton({ title, onPress }: { title: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} hitSlop={{ top: 12, bottom: 12, left: 4, right: 4 }}
      style={({ pressed }) => ({ width: 28, height: 24, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.7 : 1 })}>
      <View style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, borderRadius: 7, backgroundColor: colors.soft, opacity: 0.5 }} />
      <Text style={[styles.buttonText, { color: colors.text }]}>{title}</Text>
    </Pressable>
  );
}
