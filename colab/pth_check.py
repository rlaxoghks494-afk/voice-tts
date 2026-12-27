"""앱 코드(pth.ts)가 만든 숫자 파일을 검사합니다. Applio 폴더 안에서 실행합니다.
1) 파이썬 기준(Applio로 불러온 가중치)과 숫자가 같은지
2) 그 숫자 파일 + 소음 없는 틀로 계산한 소리가, Applio의 원래 ONNX 내보내기(같은 .pth, 소음 없음) 결과와 같은지
3) 앱에 넣을 틀(소음 있음)도 열리고 소리가 나오는지
"""
import os, shutil, sys
from pathlib import Path

import numpy as np

sys.path.append(os.getcwd())
chk = Path(sys.argv[1])
tpl = Path(sys.argv[2])

app = np.fromfile(chk / "app.weights", dtype="<f4")
ref = np.fromfile(chk / "expected.weights", dtype="<f4")
assert app.shape == ref.shape, (app.shape, ref.shape)
d = np.abs(app - ref)
print(f"weights: {app.size} values, max diff {d.max():.2e}")
assert d.max() < 1e-4 * max(1.0, np.abs(ref).max()), "앱이 쓴 숫자가 기준과 달라요"

import onnxruntime as ort
import torch
from rvc.lib.tools.onnx_export import onnx_exporter

T = 120
rng = np.random.default_rng(0)
feeds = {"phone": rng.standard_normal((1, T, 768)).astype(np.float32), "phone_lengths": np.array([T], np.int64),
         "sid": np.array([0], np.int64), "rate": np.array([1.0], np.float32),
         "pitch": rng.integers(5, 255, (1, T)).astype(np.int64), "nsff0": (rng.random((1, T)) * 200 + 100).astype(np.float32)}

shutil.copy(chk / "app.weights", chk / "voice.weights")
mine = ort.InferenceSession(str(chk / "nonoise.onnx")).run(None, feeds)[0]

orig = torch.randn_like
torch.randn_like = torch.zeros_like
try:
    onnx_exporter(str(chk / "test.pth"), str(chk / "applio.onnx"), is_half=False, device="cpu")
finally:
    torch.randn_like = orig
theirs = ort.InferenceSession(str(chk / "applio.onnx")).run(None, feeds)[0]
diff = np.abs(mine - theirs).max()
print(f"audio: {mine.shape} vs {theirs.shape}, max diff {diff:.2e}, rms {np.sqrt((theirs ** 2).mean()):.3f}")
assert mine.shape == theirs.shape and diff < 1e-3, "틀로 만든 소리가 Applio 원래 결과와 달라요"

# 앱에 넣을 틀 (소음 있음): 같은 숫자 파일로 열리는지
run = chk / "shipped"
run.mkdir(exist_ok=True)
shutil.copy(tpl / "rvc_v2_40k.onnx", run / "voice.onnx")
shutil.copy(chk / "app.weights", run / "voice.weights")
out = ort.InferenceSession(str(run / "voice.onnx")).run(None, feeds)[0]
assert np.isfinite(out).all() and out.shape == theirs.shape
print("✓ 앱용 틀도 열리고 소리가 나와요", out.shape)
