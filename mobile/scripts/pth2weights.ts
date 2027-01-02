// 검사용: 앱과 같은 코드로 .pth → voice.weights 를 만듭니다 (GitHub에서 파이썬 기준과 비교)
//   npx tsx scripts/pth2weights.ts test.pth manifest.json out.weights
import { openSync, readFileSync, writeSync, closeSync } from 'node:fs';

import { checkCompatible, pthInfo, readPth, writeWeights, type Manifest } from '../src/voice/pth';

const [pth, manifestPath, out] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
const m = readPth(new Uint8Array(readFileSync(pth)));
checkCompatible(m, manifest);
console.log('info', JSON.stringify(pthInfo(m, pth.split('/').pop()!)), 'tensors', m.weights.size);
const fd = openSync(out, 'w');
writeWeights(m, manifest, (b) => { writeSync(fd, b); }).then(() => { closeSync(fd); console.log('ok', out); });
