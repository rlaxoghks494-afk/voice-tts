"""소리 문제 진단: 같은 녹음을 4가지 방식으로 바꿔서 어디서 망가지는지 찾습니다.
Applio 폴더 안에서 Applio 가상환경 파이썬으로 실행합니다.

  A: Applio 원래 방식 (PyTorch, RMVPE 음높이)       -> 학습 자체가 잘 됐는지
  B: voice.onnx + 원본 contentvec + RMVPE           -> voice.onnx 내보내기가 괜찮은지
  C: voice.onnx + 폰용 contentvec(8비트) + RMVPE     -> 8비트 줄이기가 괜찮은지
  D: 폰과 똑같은 방식 (SWIFT 음높이)                  -> 음높이 추출이 괜찮은지
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf
import torch

sys.path.insert(0, "/content")
sys.path.insert(0, ".")
from rvc_onnx import OnnxVoice, f0_to_coarse  # noqa: E402


def fit(x: np.ndarray, n: int) -> np.ndarray:
    if len(x) >= n:
        return x[:n]
    return np.concatenate([x, np.full(n - len(x), x[-1] if len(x) else 0.0)])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--pth", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--semitones", type=float, default=0)
    a = ap.parse_args()
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    wav, _ = librosa.load(a.src, sr=16000, mono=True, duration=12)
    wav = wav.astype(np.float32)
    clip = out / "0_original.wav"
    sf.write(clip, wav, 16000)

    print("1/4 A: 학습 도구 원래 방식으로 변환 중…", flush=True)
    subprocess.run([
        sys.executable, "core.py", "infer", "--input-path", str(clip),
        "--output-path", str(out / "A_applio.wav"), "--pth-path", a.pth,
        "--index-path", "", "--index-rate", "0", "--f0-method", "rmvpe",
        "--pitch", str(int(a.semitones)), "--export-format", "WAV",
    ], check=True)

    print("2/4 폰용 모델 불러오는 중…", flush=True)
    v = OnnxVoice(a.model, providers=("CUDAExecutionProvider", "CPUExecutionProvider"))
    dev = "cuda" if torch.cuda.is_available() else "cpu"

    # 원본(32비트) contentvec 특징
    from rvc.lib.utils import load_embedding
    cv = load_embedding("contentvec").to(dev).eval().float()
    with torch.no_grad():
        feats_fp = cv(torch.from_numpy(wav)[None].to(dev))["last_hidden_state"].cpu().numpy()
    feats_q = v.vec.run(None, {"audio": wav[None, :]})[0]
    diff = np.abs(feats_fp - feats_q[:, : feats_fp.shape[1]]).mean() / (np.abs(feats_fp).mean() + 1e-9)
    print(f"폰용 말 분석 오차: {diff * 100:.1f}%")

    print("3/4 음높이 분석 중…", flush=True)
    # RMVPE 음높이 (Applio처럼 크기를 맞춘 뒤)
    from rvc.lib.predictors.f0 import RMVPE
    x = wav.copy()
    s = np.quantile(np.abs(x), 0.999)
    if s > 0:
        x /= s
    f0_rmvpe = RMVPE(device=dev, sample_rate=16000, hop_size=160).get_f0(x, filter_radius=0.03)
    f0_rmvpe = np.asarray(f0_rmvpe, np.float64) * 2 ** (a.semitones / 12)

    def run_voice(feats: np.ndarray, f0: np.ndarray) -> np.ndarray:
        feats = np.repeat(feats, 2, axis=1).astype(np.float32)
        t = feats.shape[1]
        f0 = fit(f0, t).astype(np.float32)
        y = v.voice.run(None, {
            "phone": feats, "phone_lengths": np.array([t], np.int64),
            "sid": np.array([0], np.int64), "rate": np.array([1.0], np.float32),
            "pitch": f0_to_coarse(f0.astype(np.float64))[None, :],
            "nsff0": f0[None, :],
        })[0]
        return np.asarray(y, np.float32).reshape(-1)

    print("4/4 B, C, D 변환 중…", flush=True)
    sf.write(out / "B_onnx_fp32vec_rmvpe.wav", run_voice(feats_fp, f0_rmvpe), v.sr)
    sf.write(out / "C_onnx_int8vec_rmvpe.wav", run_voice(feats_q, f0_rmvpe), v.sr)
    sf.write(out / "D_phone.wav", v.convert(wav, semitones=a.semitones, index_rate=0), v.sr)
    if v.index is not None:
        sf.write(out / "E_phone_index.wav", v.convert(wav, semitones=a.semitones, index_rate=0.5), v.sr)

    t = feats_q.shape[1] * 2
    f0_sw = v.pitch(wav, t, a.semitones)
    r = fit(f0_rmvpe, t)
    both = (r > 0) & (f0_sw > 0)
    print(f"유성음 비율  RMVPE {np.mean(r > 0) * 100:.0f}%  SWIFT {np.mean(f0_sw > 0) * 100:.0f}%")
    if both.any():
        cents = np.abs(1200 * np.log2(f0_sw[both] / r[both]))
        print(f"음높이 차이 중앙값 {np.median(cents):.0f} cent, 반음 이상 틀린 곳 {np.mean(cents > 100) * 100:.0f}%")


if __name__ == "__main__":
    main()
