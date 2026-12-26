import { test } from 'node:test';
import assert from 'node:assert/strict';

// expo-file-system 없이 이름 맞추기만 시험합니다.
import { matchModelFile } from '../src/voice/match';

test('드라이브가 바꾼 이름도 알아봅니다', () => {
  assert.equal(matchModelFile('voice.json'), 'voice.json');
  assert.equal(matchModelFile('voice (1).json'), 'voice.json');
  assert.equal(matchModelFile('contentvec.onnx'), 'contentvec.onnx');
  assert.equal(matchModelFile('Voice (2).onnx'), 'voice.onnx');
  assert.equal(matchModelFile('swift.onnx'), 'swift.onnx');
  assert.equal(matchModelFile('photo.jpg'), null);
});
