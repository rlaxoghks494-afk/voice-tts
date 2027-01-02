"""비교용 '가벼운 목소리 모델'(8비트) 만들기. 원래 voice.onnx는 건드리지 않습니다.

  python quantize_voice.py --voice <model>/voice.onnx --extracted logs/<모델>/extracted --out <model>_light

목소리 만드는 계산(Conv)을 8비트로 바꿔 폰에서 더 빨리 돌게 합니다. 8비트 범위는 학습 때 뽑아 둔
내 말 특징(extracted)으로 맞춥니다. 결과 폴더에는 voice.onnx(8비트) 하나만 생기고, 앱에는 원래 모델의
나머지 파일(voice.json, index.onnx 등)과 함께 '새 모델'로 넣어서 원래 모델과 귀로 비교합니다.
(12-29 시험: 테스트 모델에서 CPU 2.6~2.9배 빠름, 원래와 차이 약 -47dB)
"""
from __future__ import annotations

import argparse
import shutil
import time
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
from onnx import helper as h, numpy_helper as nh
from onnxruntime.quantization import CalibrationDataReader, QuantFormat, QuantType, quantize_static

T = 110            # 1.1초 창 (앱 통화: 0.75초 + 앞 0.3초 + 여유)
RATE = 0.75 / 1.1  # 앱처럼 뒤쪽만 만듦


def windows(extracted: Path | None, n: int = 24) -> list[dict]:
    rng = np.random.default_rng(0)
    feats = []
    if extracted and extracted.is_dir():
        for p in sorted(extracted.glob("*.npy"))[:200]:
            a = np.load(p).reshape(-1, 768).astype(np.float32)
            if len(a) >= T // 2:
                feats.append(np.repeat(a, 2, axis=0))  # 50 → 100 프레임/초 (RVC와 같음)
    if not feats:
        print("! 학습 특징이 없어 무작위 값으로 맞춥니다 (정확도가 떨어질 수 있어요)")
    out = []
    for k in range(n):
        if feats:
            a = feats[rng.integers(len(feats))]
            s = rng.integers(0, len(a) - T + 1)
            phone = a[s:s + T][None]
        else:
            phone = (rng.standard_normal((1, T, 768)) * 0.5).astype(np.float32)
        hz = (rng.uniform(150, 300) * 2 ** (np.sin(np.arange(T) / rng.uniform(5, 20)) / 6)).astype(np.float32)[None]
        mel = 1127 * np.log(1 + hz / 700)
        lo, hi = 1127 * np.log(1 + 50 / 700), 1127 * np.log(1 + 1100 / 700)
        pitch = np.clip(np.rint((mel - lo) * 254 / (hi - lo) + 1), 1, 255).astype(np.int64)
        out.append(dict(phone=phone, phone_lengths=np.array([T], np.int64), sid=np.array([0], np.int64),
                        rate=np.array([RATE], np.float32), pitch=pitch, nsff0=hz))
    return out


def fixed_noise(src: Path, dst: Path) -> None:
    """비교용: 무작위 잡음을 0으로 고정한 복사본 (두 모델을 같은 조건에서 비교하려고)"""
    m = onnx.load(str(src))
    nodes = []
    for n in m.graph.node:
        if n.op_type == "RandomNormalLike":
            z = n.output[0] + "_zero"
            m.graph.initializer.append(nh.from_array(np.array(0, np.float32), z))
            nodes.append(h.make_node("Mul", [n.input[0], z], list(n.output)))
        elif n.op_type == "RandomUniform":
            shape = [a for a in n.attribute if a.name == "shape"][0].ints
            nodes.append(h.make_node("Constant", [], list(n.output),
                                     value=nh.from_array(np.full(list(shape), 0.5, np.float32))))
        else:
            nodes.append(n)
    del m.graph.node[:]
    m.graph.node.extend(nodes)
    onnx.save(m, str(dst))


def timed(path: Path, feed: dict) -> tuple[np.ndarray, float]:
    o = ort.SessionOptions()
    o.intra_op_num_threads = 4
    s = ort.InferenceSession(str(path), o, providers=["CPUExecutionProvider"])
    names = {i.name for i in s.get_inputs()}
    f = {k: v for k, v in feed.items() if k in names}
    y = s.run(None, f)[0]
    ts = []
    for _ in range(5):
        t = time.time(); y = s.run(None, f)[0]; ts.append(time.time() - t)
    return y.ravel(), sorted(ts)[2] * 1000


class Reader(CalibrationDataReader):
    def __init__(self, items): self.it = iter(items)
    def get_next(self): return next(self.it, None)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice", required=True, type=Path)
    ap.add_argument("--extracted", type=Path)
    ap.add_argument("--out", required=True, type=Path)
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    tmp = a.out / "_work"
    tmp.mkdir(exist_ok=True)
    items = windows(a.extracted)
    fixed_noise(a.voice, tmp / "fp32.onnx")
    print("8비트로 바꾸는 중 (몇 분 걸려요)...")
    quantize_static(str(tmp / "fp32.onnx"), str(tmp / "int8_check.onnx"), Reader(items), quant_format=QuantFormat.QDQ,
                    op_types_to_quantize=["Conv"], activation_type=QuantType.QUInt8,
                    weight_type=QuantType.QInt8, per_channel=True)
    quantize_static(str(a.voice), str(a.out / "voice.onnx"), Reader(windows(a.extracted)), quant_format=QuantFormat.QDQ,
                    op_types_to_quantize=["Conv"], activation_type=QuantType.QUInt8,
                    weight_type=QuantType.QInt8, per_channel=True)
    x, t32 = timed(tmp / "fp32.onnx", items[0])
    y, t8 = timed(tmp / "int8_check.onnx", items[0])
    snr = 10 * np.log10((x ** 2).sum() / max(((x - y) ** 2).sum(), 1e-12))
    shutil.rmtree(tmp, ignore_errors=True)
    print(f"✓ {a.out / 'voice.onnx'} ({(a.out / 'voice.onnx').stat().st_size / 1e6:.0f}MB)")
    print(f"  이 컴퓨터에서 0.75초 만들기: 원래 {t32:.0f}ms → 8비트 {t8:.0f}ms, 원래와 차이 {-snr:.0f}dB")
    print("  (폰 속도는 다를 수 있어요. 앱 실시간 변환의 '블록 처리' 숫자로 비교하세요)")


if __name__ == "__main__":
    main()
