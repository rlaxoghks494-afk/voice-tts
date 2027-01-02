import { useState } from 'react';
import { Image, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { colors } from './ui';
import type { ModelEntry } from './voice/model';

const CIRCLE_COLORS = ['#7A5CFF', '#FF8FB1', '#34A3FF', '#22B573', '#FFA63D', '#E5484D', '#6B7080', '#14B8A6'];

/** 넣어 둔 모델을 연락처처럼 동그란 사진으로 가로로 보여 줌 (한 줄에 6개, 더 많으면 옆으로 넘김).
 *  누르면 그 모델로 바꾸기, 사진을 길게 누르면 사진 바꾸기, 이름을 길게 누르면 이름 바꾸기 (12-29 하린님) */
export function ModelRow({ models, activeId, disabled, onSelect, onPickPhoto, onRename }: {
  models: ModelEntry[]; activeId: string; disabled: boolean;
  onSelect: (id: string) => void; onPickPhoto: (id: string) => void; onRename: (id: string, name: string) => void;
}) {
  const [width, setWidth] = useState(0);
  const [editing, setEditing] = useState<ModelEntry | null>(null);
  const [draft, setDraft] = useState('');
  const item = width ? width / 6 : 0;
  const size = Math.max(36, item - 10);
  const rename = (m: ModelEntry) => { setDraft(m.name); setEditing(m); };
  return (
    // 프로필 줄을 연한 회색 직사각형으로 감싸고 밑과 살짝 띄움 (12-30 하린님)
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ backgroundColor: colors.box, borderRadius: 9, paddingVertical: 6, marginBottom: 4 }}>
      {item ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {models.map((m, i) => {
            const active = m.id === activeId;
            const select = () => { if (!disabled) onSelect(m.id); };
            return (
              <View key={m.id || 'first'} style={{ width: item, alignItems: 'center' }}>
                <Pressable onPress={select} onLongPress={() => onPickPhoto(m.id)} delayLongPress={450}
                  style={{ width: size + 6, height: size + 6, borderRadius: (size + 6) / 2, borderWidth: 3, borderColor: active ? colors.accent : 'transparent', alignItems: 'center', justifyContent: 'center', opacity: disabled && !active ? 0.5 : 1 }}>
                  {m.photo ? (
                    <Image source={{ uri: m.photo }} style={{ width: size - 2, height: size - 2, borderRadius: (size - 2) / 2 }} />
                  ) : (
                    <View style={{ width: size - 2, height: size - 2, borderRadius: (size - 2) / 2, backgroundColor: CIRCLE_COLORS[i % CIRCLE_COLORS.length], alignItems: 'center', justifyContent: 'center' }}>
                      <Text style={{ color: '#fff', fontSize: size * 0.42, fontWeight: '700' }}>{Array.from(m.name.trim())[0] ?? '?'}</Text>
                    </View>
                  )}
                </Pressable>
                <Pressable onPress={select} onLongPress={() => rename(m)} delayLongPress={450} style={{ width: item - 4, marginTop: 4 }}>
                  <Text numberOfLines={1} ellipsizeMode="tail" style={{ fontSize: 12, textAlign: 'center', color: active ? colors.text : colors.sub, fontWeight: active ? '700' : '400' }}>{m.name}</Text>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
      <Modal transparent visible={!!editing} animationType="fade" onRequestClose={() => setEditing(null)}>
        <View style={{ flex: 1, backgroundColor: '#0006', justifyContent: 'center', padding: 32 }}>
          <View style={{ backgroundColor: colors.card, borderRadius: 16, padding: 18, gap: 12 }}>
            <Text style={{ fontSize: 16, fontWeight: '700', color: colors.text }}>모델 이름</Text>
            <TextInput value={draft} onChangeText={setDraft} autoFocus placeholder={editing?.original}
              style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8, fontSize: 15, color: colors.text, backgroundColor: colors.input }} placeholderTextColor={colors.sub} />
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 18 }}>
              <Text style={{ color: colors.sub, fontSize: 15 }} onPress={() => setEditing(null)}>취소</Text>
              <Text style={{ color: colors.accent, fontSize: 15, fontWeight: '700' }} onPress={() => { if (editing) onRename(editing.id, draft); setEditing(null); }}>저장</Text>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}
