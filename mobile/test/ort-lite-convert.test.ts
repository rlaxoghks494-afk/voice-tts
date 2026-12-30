import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isLong, toFloat32 } from '../modules/ort-lite/convert';

const bytes = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

test('float64 출력(SWIFT pitch)을 올바른 값으로 읽습니다', () => {
  const r = toFloat32(bytes(new Float64Array([220.5, 0, 110.25])), 'float64');
  assert.deepEqual([...r], [220.5, 0, 110.25]);
});

test('float32, int64도 읽습니다', () => {
  assert.deepEqual([...toFloat32(bytes(new Float32Array([1.5, -2])), 'float32')], [1.5, -2]);
  assert.deepEqual([...toFloat32(bytes(new BigInt64Array([5n, -3n])), 'int64')], [5, -3]);
});

test('float32는 옮기지 않고 그대로 보고, 자리가 안 맞으면 옮겨서 같은 값', () => {
  const x = new Float32Array([0.1, -2.5, 3e-8, 1e9]);
  const b = bytes(x);
  assert.equal(toFloat32(b, 'float32').buffer, x.buffer);
  const shifted = new Uint8Array(b.length + 1);
  shifted.set(b, 1);
  assert.deepEqual(toFloat32(shifted.subarray(1), 'float32'), x);
  assert.equal(toFloat32(new Uint8Array(0), 'float32').length, 0);
});

test('메모리 돌려주기는 글 읽기 같은 긴 입력에만, 통화·실시간 조각에는 안 함', () => {
  assert.equal(isLong({ audio: { dims: [1, 235 * 160] } }), false);
  assert.equal(isLong({ phone: { dims: [1, 235, 768] } }), false);
  assert.equal(isLong({ feats: { dims: [1, 45, 768] } }), false);
  assert.equal(isLong({ audio: { dims: [1, 8 * 16000] } }), true);
  assert.equal(isLong({ phone: { dims: [1, 798, 768] } }), true);
  assert.equal(isLong({ feats: { dims: [1, 399, 768] } }), true);
});
