/** 통화 기록 (소리는 저장하지 않음): 조각마다 기다린 수, 계산 시간, 건너뛴 이유.
 *  화면에는 안 보이고, 앱 위쪽 버전 글씨를 길게 누르면 공유할 수 있어요. 끊긴 통화 하나로 진짜 원인을 보려고. */
const MAX = 3000;
const lines: string[] = [];
let saveHook: ((text: string, add: boolean) => void) | null = null;
let dirty = 0;
/** 파일에 들어 있는 줄 수. 처음에는 모르므로 통째로 한 번 씀 */
let stored = Infinity;

let stateHook: () => string = () => '?';
/** 앱이 앞(active)에 있는지 뒤(background)에 있는지 (App에서 연결) */
export function setAppStateGetter(fn: () => string) { stateHook = fn; }
export function appState() { try { return stateHook(); } catch { return '?'; } }

let perfHook: () => string = () => '';
/** 온도·코어 상태 (App에서 연결, 통화 기록에만 씀) */
export function setPerfGetter(fn: () => string) { perfHook = fn; }
export function perfInfo() { try { return perfHook(); } catch { return '?'; } }

let hintHook: ((blockMs: number, actualMs: number) => string) | null = null;
/** 안드로이드 성능 힌트 (모델을 열 때 연결) */
export function setPerfHint(fn: typeof hintHook) { hintHook = fn; }
/** 변환한 조각의 길이와 걸린 시간을 폰에 알리고, 기록에 남길 상태를 돌려줍니다. 실패해도 변환에는 영향 없음 */
export function reportWork(blockMs: number, actualMs: number): string {
  if (!hintHook) return '';
  try { return ` hint=${hintHook(blockMs, actualMs)}`; } catch { return ' hint=err'; }
}

/** add: 파일 끝에 덧붙임, 아니면 통째로 새로 씀 */
export function setCallLogSaver(fn: (text: string, add: boolean) => void) { saveHook = fn; stored = Infinity; }

/** 새로 쌓인 줄만 덧붙입니다 (12-31 유인나님). 파일이 두 배로 길어졌거나 덧붙이지 못했을 때만 통째로 다시 씀 */
function save() {
  const n = dirty, add = stored + n <= MAX * 2;
  dirty = 0;
  try {
    saveHook!(add ? '\n' + lines.slice(-n).join('\n') : lines.join('\n'), add);
    stored = add ? stored + n : lines.length;
  } catch { stored = Infinity; /* 기록 실패는 무시 */ }
}

export function callLog(line: string) {
  const d = new Date();
  const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  lines.push(`${t} ${line}`);
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
  if (++dirty >= 20 && saveHook) save();
}

export function callLogText(): string { return lines.join('\n'); }
export function loadCallLog(text: string) { lines.splice(0, lines.length, ...text.split('\n').filter(Boolean).slice(-MAX)); }
