import { Directory, File, Paths } from 'expo-file-system';

/** 앱을 다시 켜거나 업데이트해도 그대로 남는 사용자 선택 (음높이·닮은 정도 같은 설정값) */
export type Prefs = {
  semitones?: number;
  indexRate?: number;
  tone?: unknown;
  ttsRate?: number;
  text?: string;
  btMic?: boolean;
  monitor?: boolean;
  ambientGate?: boolean;
  pitchModel?: 'swift' | 'fcpe';
  lastExitSeen?: number;
  /** 다크 모드 (제목 줄 오른쪽 끝 달/해, 12-30) */
  dark?: boolean;
  /** TTS 결과 저장 폴더 (없으면 Download) */
  ttsSaveDir?: string;
  ttsSaveName?: string;
  /** 예전 TTS 결과 한 번 지우기 끝남 */
  ttsCleanup1?: boolean;
  /** 모델마다 따로 둔 조절값 (음높이·억양·밝기·닮은 정도, 12-30). 없는 모델은 위의 예전 공용 값 */
  perModel?: Record<string, ModelSettings>;
};
export type ModelSettings = { semitones?: number; indexRate?: number; tone?: unknown };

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

/** 지난번에 앱이 비정상으로 꺼졌으면 원인을 한 번만 알려 줍니다. 안드로이드 종료 기록 + 마지막 JS 오류 */
export function checkLastExit(): string | null {
  try {
    const { requireOptionalNativeModule } = require('expo-modules-core') as typeof import('expo-modules-core');
    const api = requireOptionalNativeModule<{ lastExit(): { time: number; reason: string; detail: string; pss: number } | null }>('CallVoice');
    const exit = api?.lastExit();
    const seen = loadPrefs().lastExitSeen ?? 0;
    if (!exit || !exit.reason || exit.time <= seen) return null;
    savePrefs({ lastExitSeen: exit.time });
    const when = new Date(exit.time).toLocaleString('ko-KR');
    const js = jsError();
    return `${when}에 ${exit.reason}` +
      (exit.pss ? `\n당시 메모리 사용: 약 ${Math.round(exit.pss)}MB` : '') +
      (exit.detail ? `\n안드로이드 기록: ${exit.detail}` : '') +
      (js ? `\n마지막 앱 오류: ${js}` : '');
  } catch { return null; }
}

const errFile = () => new File(dir(), 'last-error.txt');
function jsError(): string | null {
  try { const f = errFile(); return f.exists ? f.textSync().slice(0, 400) : null; } catch { return null; }
}
/** 앱 코드에서 잡히지 않은 오류를 파일에 남겨 둡니다 (다음에 켤 때 원인 안내용) */
export function recordJsErrors() {
  const g = globalThis as any;
  const prev = g.ErrorUtils?.getGlobalHandler?.();
  g.ErrorUtils?.setGlobalHandler?.((e: any, fatal?: boolean) => {
    try {
      if (!dir().exists) dir().create({ intermediates: true });
      errFile().write(`${new Date().toLocaleString('ko-KR')} ${fatal ? '(치명적) ' : ''}${e?.message ?? e}`);
    } catch { /* 기록 실패는 무시 */ }
    prev?.(e, fatal);
  });
}
