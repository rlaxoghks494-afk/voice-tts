import assert from 'node:assert/strict';
import { test } from 'node:test';

import { toFloat32 } from '../modules/ort-lite/convert';

const bytes = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

test('float64 출력(SWIFT pitch)을 올바른 값으로 읽습니다', () => {
  const r = toFloat32(bytes(new Float64Array([220.5, 0, 110.25])), 'float64');
  assert.deepEqual([...r], [220.5, 0, 110.25]);
});

test('float32, int64도 읽습니다', () => {
  assert.deepEqual([...toFloat32(bytes(new Float32Array([1.5, -2])), 'float32')], [1.5, -2]);
  assert.deepEqual([...toFloat32(bytes(new BigInt64Array([5n, -3n])), 'int64')], [5, -3]);
});
