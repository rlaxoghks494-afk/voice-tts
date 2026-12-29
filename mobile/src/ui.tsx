import { ReactNode, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

export const colors = { bg: '#F5F6FA', card: '#FFFFFF', text: '#1B1D29', sub: '#6B7080', primary: '#4F46E5', danger: '#DC2626', border: '#E3E5EC' };

export function Card({ title, hint, help, helpWarn, children }: { title: string; hint?: string; help?: string; helpWarn?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.card}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
        <Text style={styles.title}>{title}</Text>
        {help ? (
          // 제목 오른쪽 위 작은 물음표 (누르면 설명 팝업, 12-30 하린님). 누르는 자리는 물음표보다 넓게
          <Pressable onPress={() => setOpen(true)} hitSlop={14} style={{ marginLeft: 3, marginTop: -2 }}>
            <Text style={{ fontSize: 12, fontWeight: '400', color: '#6B6B80', opacity: 0.6 }}>?</Text>
          </Pressable>
        ) : null}
      </View>
      {help ? (
        <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
          {/* 화면 어디를 눌러도 닫힘 (팝업 위 포함, 밑의 버튼은 안 눌림). 글이 길면 스크롤은 닫히지 않음 */}
          <Pressable style={{ flex: 1, justifyContent: 'center', padding: 24 }} onPress={() => setOpen(false)}>
            <View style={{ backgroundColor: 'rgba(20,20,32,0.7)', borderRadius: 16, padding: 18, maxHeight: '80%' }}>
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

/** 켜고 끄는 옵션 한 줄: 왼쪽 이름, 오른쪽 스위치 + ON/OFF (폰 설정처럼, 12-30 하린님). 줄 전체를 눌러도 바뀜 */
export function Toggle({ label, sub, value, onChange, disabled }: {
  label: string; sub?: string; value: boolean; onChange: (on: boolean) => void; disabled?: boolean;
}) {
  return (
    <Pressable onPress={() => onChange(!value)} disabled={disabled}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', backgroundColor: '#EEF0F6', borderRadius: 12, paddingVertical: 12, paddingHorizontal: 14, opacity: disabled ? 0.4 : pressed ? 0.8 : 1 })}>
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 15, fontWeight: '600', color: colors.text }}>{label}</Text>
        {sub ? <Text style={{ fontSize: 12, color: colors.sub, marginTop: 2 }}>{sub}</Text> : null}
      </View>
      <Text style={{ fontSize: 13, fontWeight: '700', color: value ? colors.primary : colors.sub, marginRight: 8 }}>{value ? 'ON' : 'OFF'}</Text>
      <View style={{ width: 46, height: 28, borderRadius: 14, padding: 3, backgroundColor: value ? colors.primary : '#C5C8D2', alignItems: value ? 'flex-end' : 'flex-start' }}>
        <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: '#FFFFFF' }} />
      </View>
    </Pressable>
  );
}
