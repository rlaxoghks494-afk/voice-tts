// 서버 API 호출 모음. 서버 주소와 API 키는 앱의 "설정"에서 바꿀 수 있습니다.
import { File, Paths } from 'expo-file-system';

export type Settings = { serverUrl: string; apiKey: string };
export type Profile = { name: string; seconds: number; sources: string[] };
export type AudioFile = { uri: string; name: string; mimeType?: string | null };

function headers(s: Settings): Record<string, string> {
  return s.apiKey ? { 'x-api-key': s.apiKey } : {};
}

function url(s: Settings, path: string): string {
  return s.serverUrl.replace(/\/+$/, '') + path;
}

async function check(res: Response): Promise<Response> {
  if (!res.ok) {
    let msg = `서버 오류 (${res.status})`;
    try {
      const body = await res.json();
      if (body?.detail) msg = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail);
    } catch {}
    throw new Error(msg);
  }
  return res;
}

function appendFile(form: FormData, field: string, f: AudioFile) {
  // React Native의 FormData는 { uri, name, type } 객체로 파일을 올립니다.
  form.append(field, { uri: f.uri, name: f.name, type: f.mimeType ?? 'audio/wav' } as any);
}

// 서버가 돌려준 wav를 캐시 폴더에 저장하고 재생할 수 있는 uri를 돌려줍니다.
async function saveWav(res: Response, prefix: string): Promise<string> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const file = new File(Paths.cache, `${prefix}-${Date.now()}.wav`);
  file.create({ overwrite: true });
  file.write(bytes);
  return file.uri;
}

export async function health(s: Settings) {
  return (await check(await fetch(url(s, '/health')))).json();
}

export async function listProfiles(s: Settings): Promise<Profile[]> {
  return (await check(await fetch(url(s, '/profiles'), { headers: headers(s) }))).json();
}

export async function createProfile(s: Settings, name: string, files: AudioFile[]): Promise<Profile> {
  const form = new FormData();
  form.append('name', name);
  files.forEach((f) => appendFile(form, 'files', f));
  const res = await fetch(url(s, '/profiles'), { method: 'POST', headers: headers(s), body: form });
  return (await check(res)).json();
}

export async function deleteProfile(s: Settings, name: string) {
  await check(await fetch(url(s, `/profiles/${encodeURIComponent(name)}`), { method: 'DELETE', headers: headers(s) }));
}

export async function convertFile(s: Settings, profile: string, file: AudioFile): Promise<string> {
  const form = new FormData();
  form.append('profile', profile);
  appendFile(form, 'file', file);
  const res = await fetch(url(s, '/convert'), { method: 'POST', headers: headers(s), body: form });
  return saveWav(await check(res), 'converted');
}

export async function textToSpeech(s: Settings, profile: string, text: string): Promise<string> {
  const form = new FormData();
  form.append('profile', profile);
  form.append('text', text);
  const res = await fetch(url(s, '/tts'), { method: 'POST', headers: headers(s), body: form });
  return saveWav(await check(res), 'tts');
}

export function realtimeUrl(s: Settings, profile: string): string {
  const base = url(s, '/realtime').replace(/^http/, 'ws');
  const q = new URLSearchParams({ profile, ...(s.apiKey ? { key: s.apiKey } : {}) });
  return `${base}?${q.toString()}`;
}
