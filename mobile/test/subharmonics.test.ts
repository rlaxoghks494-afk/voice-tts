// 음높이 바로잡기가 colab/rvc_onnx.py(= Applio Swift.py 규칙)와 같은 결과인지 확인
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { repairSubharmonics } from '../src/voice/dsp';

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'subharmonics.json'), 'utf8'));

test('옥타브 아래로 떨어진 구간을 원래 높이로 되돌립니다', () => {
  const r = repairSubharmonics(cases[0].pitch, cases[0].conf);
  for (let i = 10; i < 16; i++) assert.ok(Math.abs(r.pitch[i] - 200) < 1e-9);
});

test('파이썬 쪽과 결과가 같습니다', () => {
  for (const c of cases) {
    const r = repairSubharmonics(c.pitch, c.conf);
    for (let i = 0; i < c.pitch.length; i++) {
      assert.ok(Math.abs(r.pitch[i] - c.outPitch[i]) < 1e-6, `pitch ${i}`);
      assert.ok(Math.abs(r.confidence[i] - c.outConf[i]) < 1e-9, `conf ${i}`);
    }
  }
});
