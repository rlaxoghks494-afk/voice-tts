import { concat, F0_MAX, F0_MIN, FRAME_HOP, SR_16K } from './dsp';
import type { PitchReader } from './engine';

// '‽' = ?! / !? (놀람), '~' = 길게 늘이는 끝 (12-30 하린님)
type Mark = '?' | '!' | '‽' | '~' | '.' | ',' | '…' | '';
type Phrase = { text: string; mark: Mark };
export type Ending = { start: number; end: number; mark: Mark }; // 10ms 프레임, end 제외

function markOf(run: string): Mark {
  if (/[?？]/.test(run) && /[!！]/.test(run)) return '‽';
  if (/[?？]/.test(run)) return '?';
  if (/[!！]/.test(run)) return '!';
  if (/…|\.{2}/.test(run)) return '…';
  if (/[.。．]/.test(run)) return '.';
  if (/[~～〜]/.test(run)) return '~';
  if (/\n/.test(run)) return '.'; // 줄바꿈은 마침표처럼
  return ',';
}

/** 문장부호를 TTS에도 그대로 보낸다. 숫자, 버전, 웹 주소 안쪽은 분리하지 않는다. */
export function phrases(text: string): Phrase[] {
  const parts: Phrase[] = [];
  const tokens = /(?:https?:\/\/|www\.)[^\s<>"“”]+|[?？!！.,，。．…~～〜]+["'”’」』)\]）]*|\s*\n\s*/gi;
  let start = 0;
  let m: RegExpExecArray | null;
  while ((m = tokens.exec(text)) !== null) {
    const i = m.index;
    let run = m[0];
    if (/^(https?:|www\.)/i.test(run)) {
      const end = run.match(/[?？!！.,，。．…]+$/);
      if (!end) continue;
      run = end[0];
    }
    const stop = i + m[0].length;
    const prev = text[i - 1] ?? '';
    const next = text[stop] ?? '';
    if (/^[.,，．]$/.test(run) && /\d/.test(prev) && /\d/.test(next)) continue;
    // 3~5시 같은 숫자 사이 물결은 그대로 읽게 둠
    if (/^[~～〜]+$/.test(run) && /\d/.test(prev) && /\d/.test(text[i + run.length] ?? '')) continue;
    if (run === '.' && /[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)) continue;
    const part = text.slice(start, stop).trim();
    if (!/[^?？!！.,，。．…\s"'“”‘’「」『』()\[\]（）]/.test(part)) continue;
    parts.push({ text: part, mark: markOf(run) });
    start = stop;
  }
  const tail = text.slice(start).trim();
  if (tail) {
    if (parts.length && /^[?？!！.,，。．…\s"'”’」』)\]）]+$/.test(tail)) {
      const last = parts[parts.length - 1];
      last.text += tail;
      last.mark = markOf(last.mark + tail);
    } else parts.push({ text: tail, mark: '' });
  }
  return parts;
}

const gapMs = { ',': 145, '.': 290, '?': 310, '!': 270, '‽': 330, '~': 360, '…': 520, '': 0 };

/** '~' 끝: 마지막 약 0.2초를 1.6배로 늘린다 (겹쳐 잇기). 변환 모델이 다시 만들어서 이음새는 거의 안 남음 */
export function drawOut(wav: Float32Array, end: number, sec = 0.2, factor = 1.6): Float32Array {
  const len = Math.min(end, Math.round(SR_16K * sec));
  const from = end - len;
  if (len < 960) return wav;
  const win = 480, hopOut = 240, hopIn = hopOut / factor;
  const outLen = Math.round(len * factor);
  const out = new Float32Array(outLen + win);
  const norm = new Float32Array(outLen + win);
  for (let o = 0, k = 0; o < outLen; o += hopOut, k++) {
    const src = from + Math.min(len - win, Math.round(k * hopIn));
    for (let j = 0; j < win; j++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * j) / (win - 1));
      out[o + j] += (wav[src + j] ?? 0) * w;
      norm[o + j] += w;
    }
  }
  const stretched = new Float32Array(outLen);
  for (let j = 0; j < outLen; j++) stretched[j] = norm[j] > 1e-3 ? out[j] / norm[j] : 0;
  // 앞부분과 이음: 10ms 겹쳐 부드럽게
  const res = new Float32Array(wav.length - len + outLen);
  res.set(wav.subarray(0, from), 0);
  res.set(stretched, from);
  const fade = Math.min(160, from);
  for (let j = 0; j < fade; j++) {
    const t = j / fade;
    res[from + j] = wav[from + j] * (1 - t) + stretched[j] * t;
  }
  res.set(wav.subarray(end), from + outLen);
  return res;
}

export async function renderReading(text: string, rate: number, synth: (s: string) => Promise<Float32Array>) {
  const parts = phrases(text);
  const audio: Float32Array[] = [];
  const endings: Ending[] = [];
  let length = 0, pauseLeft = 0;
  for (const [i, part] of parts.entries()) {
    let wav = await synth(part.text);
    // 합성기가 이미 넣은 양쪽 무음을 정리한다. 자음 보호를 위해 양쪽 25ms는 남긴다.
    let a = 0, b = wav.length;
    while (a < b && Math.abs(wav[a]) < 0.0005) a++;
    while (b > a && Math.abs(wav[b - 1]) < 0.0005) b--;
    if (a === b) throw new Error((i + 1) + '번째 구절에서 음성이 생성되지 않았어요.');
    if (part.mark === '~') {
      const before = wav.length;
      wav = drawOut(wav, b);
      b += wav.length - before;
    }
    const left = i ? Math.max(0, a - 400) : 0;
    const right = i + 1 === parts.length ? wav.length : Math.min(wav.length, b + 400);
    if (i) {
      const pad = Math.max(0, pauseLeft - (a - left));
      audio.push(new Float32Array(pad));
      length += pad;
    }
    const start = Math.floor(length / FRAME_HOP);
    audio.push(wav.subarray(left, right));
    length += right - left;
    if (part.mark && part.mark !== ',') {
      endings.push({ start, end: Math.ceil(length / FRAME_HOP), mark: part.mark });
    }
    if (i + 1 < parts.length) {
      const pause = Math.round(SR_16K * gapMs[part.mark] / (1000 * Math.sqrt(rate)));
      pauseLeft = pause - (right - b);
    }
  }
  return { wav: concat(audio), endings };
}

// 긴 글에서도 분석기 입력은 약 8초로 제한한다. 겹친 문맥을 제외하고 한 번만 이어 붙인다.
export async function readingPitch(reader: Pick<PitchReader, 'pitch'>, wav: Float32Array) {
  const pitch = new Float32Array(Math.ceil(wav.length / FRAME_HOP));
  for (let i = 0; i < pitch.length; i += 800) {
    const from = Math.max(0, i - 40), to = Math.min(pitch.length, i + 840);
    const local = await reader.pitch(wav.subarray(from * FRAME_HOP, to * FRAME_HOP), to - from);
    pitch.set(local.subarray(i - from, i - from + 800), i);
  }
  return pitch;
}

function median(arr: number[]) {
  return arr.sort((a, b) => a - b)[arr.length >> 1];
}

/** 느낌표 끝 글자를 키울 구간(10ms 프레임)과 세기(dB) */
export type Accent = { from: number; to: number; db: number };

/** 음색·억양 폭을 맞춘 뒤 부족한 변화만 더한다. 무성음과 쉼에는 음높이를 만들지 않는다.
 *  물음표는 끝을 약 5반음까지(최대 7), 느낌표는 4반음 올렸다(최대 6) 끝을 1반음 낮추고 마지막 글자를 +2.5dB (12-30 하린님) */
export function shapeEndings(f0: Float32Array, endings: Ending[], expression = 1): Accent[] {
  const accents: Accent[] = [];
  for (const { start, end, mark } of endings) {
    if (!mark || mark === ',') continue;
    const voiced: number[] = [];
    for (let i = Math.min(end, f0.length) - 1; i >= start; i--) {
      if (voiced.length && (voiced[0] - i >= 28 || voiced[voiced.length - 1] - i > 8)) break;
      if (f0[i] > 0 && Number.isFinite(f0[i])) voiced.push(i);
    }
    if (voiced.length < 5) continue;
    voiced.reverse();
    const notes = voiced.map(i => 12 * Math.log2(f0[i]));
    const n = Math.min(5, Math.floor(notes.length / 3));
    const first = median(notes.slice(0, n));
    const change = median(notes.slice(-n)) - first;
    const strength = Math.min(1, voiced.length / 12) * expression;
    let delta = 0;
    if (mark === '?') delta = Math.max(0, Math.min(7, 5 * strength - change));
    if (mark === '‽') delta = Math.max(0, Math.min(8, 6 * strength - change));
    if (mark === '.' || mark === '…') {
      const fall = mark === '.' ? 1.6 : 0.8;
      delta = Math.min(0, Math.max(-2.5, -fall * strength - change));
    }
    const hump = mark === '!' ? 4 : mark === '‽' ? 3 : mark === '~' ? 1.5 : 0;
    const emphasis = hump ? Math.min(6, Math.max(0, hump * strength - (Math.max(...notes) - first))) : 0;
    if (mark === '‽') accents.push({ from: voiced[0], to: voiced[voiced.length - 1] + 1, db: 2 * Math.min(1, expression) });
    if (mark === '!') {
      delta = -1 * strength;
      accents.push({ from: voiced[0], to: voiced[voiced.length - 1] + 1, db: 2.5 * Math.min(1, expression) });
    }
    for (const [j, frame] of voiced.entries()) {
      const x = j / (voiced.length - 1);
      const shift = delta * x * x * (3 - 2 * x) + emphasis * Math.sin(Math.PI * x) ** 2;
      if (shift && f0[frame] >= F0_MIN && f0[frame] <= F0_MAX) {
        f0[frame] = Math.max(F0_MIN, Math.min(F0_MAX, f0[frame] * 2 ** (shift / 12)));
      }
    }
  }
  return accents;
}

/** 느낌표 끝 글자 소리를 부드럽게 키운다 (가운데에서 가장 크게, 앞뒤는 서서히). 프레임 = 10ms */
export function applyAccents(y: Float32Array, accents: Accent[], sr: number) {
  const per = sr / 100;
  for (const { from, to, db } of accents) {
    const a = Math.floor(from * per), b = Math.min(y.length, Math.ceil(to * per));
    if (b - a < 2) continue;
    const peak = 10 ** (db / 20) - 1;
    for (let i = a; i < b; i++) {
      const x = (i - a) / (b - a - 1);
      y[i] *= 1 + peak * Math.sin(Math.PI * x) ** 2;
    }
  }
}
