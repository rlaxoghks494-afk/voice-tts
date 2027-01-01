import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { VoiceEngine } from '../src/voice/engine';

// 폰에만 있는 것들은 가짜로: 마이크와 소리 내보내기가 몇 개 열려 있는지만 셈
let mics = 0, outs = 0;
let granted: Promise<string> = Promise.resolve('Granted');
let micOpens: Promise<void> = Promise.resolve();
let closeApp: () => void = () => {};
const queue = { connect() {}, start() {}, stop() {}, enqueueBuffer: () => '1', onbufferended: null };
const fakes: Record<string, unknown> = {
  react: { useSyncExternalStore: (_watch: unknown, view: () => unknown) => view() },
  'react-native': { Platform: { OS: 'android' } },
  'expo-modules-core': { requireOptionalNativeModule: () => ({ aecAvailable: () => true, addListener: (name: string, f: () => void) => { if (name === 'appClosed') closeApp = f; } }) },
  'react-native-audio-api': {
    AudioContext: class { currentTime = 0; destination = {}; constructor() { outs++; } createBufferQueueSource() { return queue; } async close() { outs--; } },
    AudioRecorder: class {
      on = false;
      onAudioReady() {} clearOnAudioReady() {}
      async start() { await micOpens; this.on = true; mics++; return { status: 'success' }; }
      async stop() { if (this.on) { this.on = false; mics--; } }
    },
    AudioManager: {
      getDevicesInfo: async () => ({ availableInputs: [], availableOutputs: [] }), setInputDevice: async () => {}, setAudioSessionActivity: async () => {},
      requestRecordingPermissions: () => granted, addSystemEventListener: () => ({ remove() {} }),
    },
  },
};
const loader = Module as unknown as { _load(id: string, ...rest: unknown[]): unknown };
const load = loader._load;
loader._load = (id, ...rest) => fakes[id] ?? load.call(loader, id, ...rest);
const { useRealtime, runningEngine } = require('../src/voice/useRealtime') as typeof import('../src/voice/useRealtime');

const held: boolean[] = [];
const engine = { sr: 40000, outHop: 400, hold: (on: boolean) => { held.push(on); } } as unknown as VoiceEngine;
const settle = () => new Promise((r) => setTimeout(r, 20));

test('앱을 종료하면 실시간 변환이 꺼지고, 다시 열어 켜면 하나만 돎', async () => {
  await useRealtime().start(engine, 0);
  assert.deepEqual([useRealtime().status, mics, outs, runningEngine()], ['live', 1, 1, engine]);
  closeApp();
  await settle();
  assert.deepEqual([useRealtime().status, mics, outs, runningEngine()], ['idle', 0, 0, null]);
  assert.equal(held.at(-1), false);
  await useRealtime().start(engine, 0);
  assert.deepEqual([useRealtime().status, mics, outs], ['live', 1, 1]);
  await useRealtime().stop();
});

test('종료가 아닌데 화면만 새로 만들어지면 변환은 이어지고, 새 화면에서 멈출 수 있음', async () => {
  await useRealtime().start(engine, 0);
  const screen = useRealtime(); // 새 화면
  assert.equal(screen.status, 'live');
  await screen.start(engine, 0); // 또 눌려도 하나만
  assert.deepEqual([mics, outs], [1, 1]);
  await screen.stop();
  assert.deepEqual([useRealtime().status, mics, outs], ['idle', 0, 0]);
});

test('켜지는 도중에 앱을 종료해도 마이크가 남지 않음', async () => {
  let go = () => {};
  granted = new Promise((r) => { go = () => r('Granted'); });
  let starting = useRealtime().start(engine, 0);
  await settle();
  closeApp(); go();
  await starting; await settle();
  assert.deepEqual([useRealtime().status, mics, outs], ['idle', 0, 0]);

  granted = Promise.resolve('Granted');
  micOpens = new Promise((r) => { go = r; });
  starting = useRealtime().start(engine, 0);
  await settle();
  closeApp(); await settle(); go();
  await starting; await settle();
  assert.deepEqual([useRealtime().status, mics, outs], ['idle', 0, 0]);
});
