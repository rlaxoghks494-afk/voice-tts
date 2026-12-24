import { Directory, File, Paths } from 'expo-file-system';

import type { AudioFile } from './Recorder';

/** 앱을 다시 켜거나 업데이트해도 그대로 남는 사용자 선택 (설정값, 마지막으로 고른 녹음·파일) */
export type Prefs = {
  semitones?: number;
  indexRate?: number;
  speakerMode?: boolean;
  tone?: unknown;
  ttsRate?: number;
  text?: string;
  source?: AudioFile;
};

const dir = () => new Directory(Paths.document, 'prefs');
const file = () => new File(dir(), 'prefs.json');

export function loadPrefs(): Prefs {
  try {
    const f = file();
    if (!f.exists) return {};
    const p = JSON.parse(f.textSync()) as Prefs;
    if (p.source && !new File(p.source.uri).exists) delete p.source;
    return p;
  } catch { return {}; }
}

let pending: Prefs = {};
export function savePrefs(patch: Prefs) {
  try {
    pending = { ...loadPrefs(), ...pending, ...patch };
    if (!dir().exists) dir().create({ intermediates: true });
    file().write(JSON.stringify(pending));
  } catch { /* 저장 못 해도 앱 사용에는 문제없음 */ }
}

/** 고른 녹음·파일을 앱 보관함에 복사해 둡니다 (임시 폴더는 폰이 지울 수 있어서) */
export function keepSource(f: AudioFile): AudioFile {
  try {
    if (!dir().exists) dir().create({ intermediates: true });
    const ext = (f.name.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? '.m4a').toLowerCase();
    for (const old of dir().list()) if (old instanceof File && old.name.startsWith('source')) old.delete();
    const dest = new File(dir(), `source-${Date.now()}${ext}`);
    new File(f.uri).copy(dest);
    const kept = { ...f, uri: dest.uri };
    savePrefs({ source: kept });
    return kept;
  } catch { return f; }
}
