import { Directory, File, Paths } from 'expo-file-system';

/** 앱을 다시 켜거나 업데이트해도 그대로 남는 사용자 선택 (음높이·닮은 정도 같은 설정값) */
export type Prefs = {
  semitones?: number;
  indexRate?: number;
  speakerMode?: boolean;
  tone?: unknown;
  ttsRate?: number;
  text?: string;
  btMic?: boolean;
  monitor?: boolean;
};

const dir = () => new Directory(Paths.document, 'prefs');
const file = () => new File(dir(), 'prefs.json');

export function loadPrefs(): Prefs {
  try {
    const f = file();
    if (!f.exists) return {};
    const p = JSON.parse(f.textSync()) as Prefs;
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
