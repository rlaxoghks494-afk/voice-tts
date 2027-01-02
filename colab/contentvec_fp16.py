"""말 분석 모델(contentvec.onnx, fp32 약 380MB)을 fp16(약 190MB)으로 바꾸고, 결과가 얼마나 같은지 잽니다.

사용:  python contentvec_fp16.py --src contentvec.onnx --out contentvec_fp16.onnx
입출력은 그대로 float32라서 앱 코드는 바꿀 필요가 없습니다.
"""
import argparse
import os
import resource
import subprocess
import sys
import time
from pathlib import Path

import numpy as np


def convert(src: Path, out: Path) -> Path:
    import onnx
    from onnxruntime.transformers.onnx_model import OnnxModel

    # onnxruntime의 변환기는 Cast 노드까지 맞춰 줍니다 (onnxconverter-common은 Cast 타입이 어긋남)
    m = OnnxModel(onnx.load(str(src)))
    m.convert_float_to_float16(keep_io_types=True, use_symbolic_shape_infer=True)
    m.save_model_to_file(str(out))
    return out


def speechlike(seconds: float, seed: int) -> np.ndarray:
    sr = 16000
    rng = np.random.default_rng(seed)
    n = int(sr * seconds)
    t = np.arange(n) / sr
    f0 = 150 + 60 * np.sin(2 * np.pi * 0.7 * t + seed)
    phase = 2 * np.pi * np.cumsum(f0) / sr
    env = 0.5 + 0.5 * np.sin(2 * np.pi * 3.0 * t) ** 2
    voiced = sum(np.sin(k * phase) / k for k in range(1, 20))
    noise = rng.normal(0, 0.3, n) * (np.sin(2 * np.pi * 1.3 * t) > 0.6)  # ㅅ 같은 마찰음
    x = (voiced * env + noise) * 0.2
    return (x / np.max(np.abs(x)) * 0.6).astype(np.float32)


def measure(path: Path) -> None:
    """다른 프로세스에서 열어 최대 메모리와 속도를 잽니다."""
    import onnxruntime as ort

    so = ort.SessionOptions()
    opt = os.environ.get("OPT", "all")
    so.graph_optimization_level = {"basic": ort.GraphOptimizationLevel.ORT_ENABLE_BASIC,
                                   "ext": ort.GraphOptimizationLevel.ORT_ENABLE_EXTENDED,
                                   "all": ort.GraphOptimizationLevel.ORT_ENABLE_ALL}[opt]
    so.enable_cpu_mem_arena = os.environ.get("ARENA", "1") == "1"
    so.intra_op_num_threads = 4
    rss0 = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    s = ort.InferenceSession(str(path), sess_options=so, providers=["CPUExecutionProvider"])
    rss_load = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    x = speechlike(0.7, 1)[None]
    s.run(None, {"audio": x})
    t0 = time.time()
    for _ in range(5):
        s.run(None, {"audio": x})
    ms = (time.time() - t0) / 5 * 1000
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    print(f"MEASURE {path.name} opt={opt} arena={so.enable_cpu_mem_arena} size={path.stat().st_size / 1e6:.0f}MB "
          f"start={rss0:.0f}MB after_load={rss_load:.0f}MB peak_run={rss:.0f}MB run_0.7s={ms:.0f}ms")


def compare(a: Path, b: Path) -> float:
    import onnxruntime as ort

    sa = ort.InferenceSession(str(a), providers=["CPUExecutionProvider"])
    sb = ort.InferenceSession(str(b), providers=["CPUExecutionProvider"])
    worst = 1.0
    for i, sec in enumerate((0.5, 1.0, 3.0)):
        x = speechlike(sec, i)[None]
        fa = sa.run(None, {"audio": x})[0][0]
        fb = sb.run(None, {"audio": x})[0][0]
        cos = np.sum(fa * fb, -1) / (np.linalg.norm(fa, axis=-1) * np.linalg.norm(fb, axis=-1) + 1e-9)
        rel = np.linalg.norm(fa - fb) / np.linalg.norm(fa)
        print(f"{sec}s: 프레임 {fa.shape[0]} 코사인 최소={cos.min():.5f} 평균={cos.mean():.5f} 상대오차={rel:.4f}")
        worst = min(worst, float(cos.min()))
    return worst


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=Path("contentvec_fp16.onnx"))
    ap.add_argument("--measure", type=Path, help="(내부용) 이 파일의 메모리·속도만 잼")
    a = ap.parse_args()
    if a.measure:
        measure(a.measure)
        sys.exit(0)
    convert(a.src, a.out)
    print(f"✓ {a.out} ({a.out.stat().st_size / 1e6:.0f} MB)")
    worst = compare(a.src, a.out)
    for p in (a.src, a.out):
        for opt in ("all", "ext", "basic"):
            for arena in ("1", "0"):
                subprocess.run([sys.executable, __file__, "--src", str(a.src), "--measure", str(p)], check=True,
                               env={**os.environ, "OPT": opt, "ARENA": arena})
    # int8(진단 C, 소리 뭉개짐)과 비교할 수 있게 기준을 엄격하게 둡니다
    assert worst > 0.995, f"fp16 결과가 원래와 너무 달라요 (코사인 {worst:.4f})"
    print("✓ fp16 확인 완료")
