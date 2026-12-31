// 앱 기록 저장: 새 줄만 덧붙이고, 가끔만 통째로 다시 씀
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callLog, callLogText, loadCallLog, setCallLogSaver } from '../src/voice/callLog';

test('기록은 새 줄만 덧붙이고, 다시 켜면 그대로 읽힘. 덧붙이지 못하면 통째로 다시 씀', () => {
  let file = '', whole = 0, wrote = 0, fail = false;
  setCallLogSaver((text, add) => { if (fail) throw new Error('x'); if (!add) whole++; wrote += text.length; file = add ? file + text : text; });
  const last = () => file.split('\n').slice(-3000).join('\n');
  for (let i = 0; i < 2000; i++) callLog(`줄 ${i}`);
  assert.equal(whole, 1); assert.equal(file, callLogText()); assert.equal(wrote, file.length);
  for (let i = 0; i < 4500; i++) callLog(`더 ${i}`);
  assert.equal(whole, 2); assert.equal(last(), callLogText()); assert.ok(file.split('\n').length <= 6000);
  fail = true; for (let i = 0; i < 20; i++) callLog('못 씀'); fail = false;
  for (let i = 0; i < 20; i++) callLog('다시');
  assert.equal(whole, 3); assert.equal(file, callLogText());
  const before = callLogText(); loadCallLog(file); assert.equal(callLogText(), before);
});
