import { requireOptionalNativeModule } from 'expo-modules-core';
import { Directory, File, Paths } from 'expo-file-system';
import { loadPrefs, savePrefs } from './prefs';

/** TTS 결과를 고른 폴더(처음엔 폰의 Download 폴더)에 읽을 때마다 새 파일로 저장 (12-30 하린님).
 *  앱은 그 폴더의 파일을 덮어쓰거나 지우지 않아요. 저장 위치 글자를 길게 누르면 폴더를 바꿈 */
const native = () => requireOptionalNativeModule<{ saveToDownloads(src: string, name: string): Promise<string> }>('CallVoice');

function stamp() {
  const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 저장 위치 이름 (긴 경로 대신). 폴더를 고른 적이 없으면 '다운로드' */
export function saveDirLabel(): string {
  const p = loadPrefs();
  return p.ttsSaveDir ? p.ttsSaveName || '고른 폴더' : '다운로드';
}

/** 폴더 고르기 (안드로이드 폴더 선택 화면). 고른 폴더는 다시 켜도 기억 */
export async function pickSaveDir(): Promise<string | null> {
  try {
    const dir = await Directory.pickDirectoryAsync();
    const raw = decodeURIComponent(dir.uri);
    const name = (raw.split(/[:/]/).filter(Boolean).pop() ?? '').trim() || '고른 폴더';
    savePrefs({ ttsSaveDir: dir.uri, ttsSaveName: name === 'Download' ? '다운로드' : name });
    return name;
  } catch { return null; } // 취소
}

/** 결과 파일을 저장 위치에 복사합니다. 고른 폴더에 못 쓰면 Download에 저장하고 그렇게 알려 줌 */
export async function autoSave(uri: string): Promise<string> {
  const name = `음성TTS-${stamp()}.wav`;
  const p = loadPrefs();
  if (p.ttsSaveDir) {
    try {
      const dir = new Directory(p.ttsSaveDir);
      const out = dir.createFile(name, 'audio/wav');
      out.write(await new File(uri).bytes());
      return `${p.ttsSaveName || '고른 폴더'}에 저장했어요`;
    } catch {
      await toDownloads(uri, name);
      return '고른 폴더에 저장하지 못해서 다운로드에 저장했어요. 저장 위치를 길게 눌러 다시 골라 주세요.';
    }
  }
  await toDownloads(uri, name);
  return '다운로드에 저장했어요';
}

async function toDownloads(uri: string, name: string) {
  const api = native();
  if (!api) throw new Error('다운로드 폴더에 저장하지 못했어요.');
  await api.saveToDownloads(uri, name);
}

/** 업데이트 뒤 한 번만: 앱 폴더에 쌓인 예전 TTS 결과(tts-숫자.wav)만 지움. 모델·등록·사진·설정은 안 건드림 */
export function cleanupOldTtsOnce() {
  const p = loadPrefs();
  if (p.ttsCleanup1) return;
  try {
    for (const item of new Directory(Paths.document).list()) {
      if (item instanceof File && /^tts-\d+\.wav$/.test(item.name)) { try { item.delete(); } catch {} }
    }
  } catch { /* 다음에 다시 */ return; }
  savePrefs({ ttsCleanup1: true });
}
