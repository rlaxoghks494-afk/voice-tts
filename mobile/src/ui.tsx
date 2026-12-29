import { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

export const colors = { bg: '#F5F6FA', card: '#FFFFFF', text: '#1B1D29', sub: '#6B7080', primary: '#4F46E5', danger: '#DC2626', border: '#E3E5EC' };

export function Card({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{title}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      <View style={{ gap: 10, marginTop: 10 }}>{children}</View>
    </View>
  );
}

export function Button({ title, sub, onPress, onLongPress, kind = 'primary', disabled, busy }: {
  title: string; sub?: string; onPress: () => void; onLongPress?: () => void; kind?: 'primary' | 'secondary' | 'danger'; disabled?: boolean; busy?: boolean;
}) {
  const bg = kind === 'primary' ? colors.primary : kind === 'danger' ? colors.danger : '#EEF0F6';
  const fg = kind === 'secondary' ? colors.text : '#FFFFFF';
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} disabled={disabled || busy} style={({ pressed }) => [styles.button, sub !== undefined && { minHeight: 64, justifyContent: 'center' }, { backgroundColor: bg, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 }]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[styles.buttonText, { color: fg }]}>{title}</Text>}
      {sub && !busy ? <Text style={{ fontSize: 12, color: kind === 'secondary' ? colors.sub : '#FFFFFFCC', marginTop: 2 }}>{sub}</Text> : null}
    </Pressable>
  );
}

export const styles = StyleSheet.create({
  card: { backgroundColor: colors.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: colors.border },
  title: { fontSize: 18, fontWeight: '700', color: colors.text },
  hint: { fontSize: 13, color: colors.sub, marginTop: 4, lineHeight: 19 },
  button: { borderRadius: 12, paddingVertical: 13, alignItems: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, fontSize: 15, color: colors.text, backgroundColor: '#FAFBFD' },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: { borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1 },
  small: { fontSize: 13, color: colors.sub },
});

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
