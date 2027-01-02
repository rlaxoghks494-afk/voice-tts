// 녹음 버튼: 누르면 녹음 시작, 다시 누르면 멈추고 파일을 넘겨줍니다.
import { RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder, useAudioRecorderState } from 'expo-audio';
import { useEffect, useState } from 'react';
import { Alert } from 'react-native';

import { Button } from './ui';

export type AudioFile = { uri: string; name: string; mimeType?: string | null };

export function RecordButton({ label, onRecorded, disabled, onActiveChange }: {
  label: string;
  disabled?: boolean;
  onRecorded: (f: AudioFile) => void | Promise<void>;
  onActiveChange?: (active: boolean) => void;
}) {
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const state = useAudioRecorderState(recorder, 200);

  const [pending, setPending] = useState(false);
  useEffect(() => {
    onActiveChange?.(pending || state.isRecording);
  }, [pending, state.isRecording, onActiveChange]);

  async function toggle() {
    setPending(true);
    try {
      await toggleRecording();
    } finally {
      setPending(false);
    }
  }

  async function toggleRecording() {
    if (state.isRecording) {
      await recorder.stop();
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
      if (recorder.uri) await onRecorded({ uri: recorder.uri, name: `녹음-${Date.now()}.m4a`, mimeType: 'audio/mp4' });
      return;
    }
    const perm = await requestRecordingPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('마이크 권한이 필요합니다.');
      return;
    }
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    await recorder.prepareToRecordAsync();
    recorder.record();
  }

  const secs = Math.floor((state.durationMillis ?? 0) / 1000);
  return <Button disabled={pending || (disabled && !state.isRecording)} title={state.isRecording ? `■ 멈추기 (${secs}초)` : `● ${label}`} onPress={toggle} kind={state.isRecording ? 'danger' : 'secondary'} />;
}
