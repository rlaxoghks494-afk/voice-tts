"""FCPE 음높이 모델(torchfcpe, MIT)을 폰용 fcpe.onnx로 내보냅니다.

폰 앱의 SWIFT 음높이 모델과 입출력 이름이 같습니다:
  입력  audio [1, N] (16kHz), fmin [], fmax []
  출력  pitch [T] (Hz, 무성음 0), confidence [T] (0~1, 0.5 이상이면 유성음)
  T = N // 160 + 1 (10ms 간격)

멜 스펙트로그램은 고정 DFT 합성곱으로 계산해서 STFT 연산 없이도 돌아갑니다.
사용:  python export_fcpe.py --out fcpe.onnx [--check]
"""
import argparse
import math
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

THRESHOLD = 0.006  # Applio가 FCPE에 쓰는 값


class FcpeForPhone(nn.Module):
    def __init__(self, infer_model, threshold: float = THRESHOLD):
        super().__init__()
        mel = infer_model.wav2mel.mel_extractor
        self.net = infer_model.model
        self.threshold = threshold
        self.n_fft, self.win, self.hop = mel.n_fft, mel.win_size, mel.hop_length
        self.clip = mel.clip_val
        w = torch.hann_window(self.win)
        if self.win < self.n_fft:  # torch.stft처럼 창을 가운데에 둡니다
            left = (self.n_fft - self.win) // 2
            w = F.pad(w, (left, self.n_fft - self.win - left))
        k = torch.arange(self.n_fft // 2 + 1, dtype=torch.float64)[:, None]
        n = torch.arange(self.n_fft, dtype=torch.float64)[None, :]
        ang = 2 * math.pi * k * n / self.n_fft
        self.register_buffer("kr", (torch.cos(ang) * w.double()).float()[:, None, :])
        self.register_buffer("ki", (-torch.sin(ang) * w.double()).float()[:, None, :])
        self.register_buffer("mel_basis", mel.mel_basis.clone().float())
        self.register_buffer("cents", self.net.cent_table.clone().float())
        self.out_dims = int(self.net.out_dims)

    def forward(self, audio: torch.Tensor, fmin: torch.Tensor, fmax: torch.Tensor):
        # Applio처럼 크기를 맞춘 뒤 읽습니다 (작은 목소리도 같은 기준으로)
        peak = torch.clamp(audio.abs().max(), min=1e-4)
        y = (audio / peak).unsqueeze(1)
        pad_left = (self.win - self.hop) // 2
        pad_right = (self.win - self.hop + 1) // 2
        y = F.pad(y, (pad_left, pad_right), mode="reflect")
        re = F.conv1d(y, self.kr, stride=self.hop)
        im = F.conv1d(y, self.ki, stride=self.hop)
        spec = torch.sqrt(re * re + im * im + 1e-9)
        mel = torch.log(torch.clamp(torch.matmul(self.mel_basis, spec), min=self.clip))
        mel = mel.transpose(1, 2)
        mel = torch.cat([mel, mel[:, -1:, :]], 1)  # 프레임 수 = N // hop + 1
        latent = self.net(mel)  # [1, T, out_dims]
        conf, idx = latent.max(-1, keepdim=True)
        local = torch.clamp(torch.arange(9, device=idx.device) + (idx - 4), 0, self.out_dims - 1)
        y_l = torch.gather(latent, -1, local)
        c_l = self.cents[local]
        cents = (c_l * y_l).sum(-1) / y_l.sum(-1)
        f0 = 10.0 * torch.pow(2.0, cents / 1200.0)
        conf = conf[..., 0]
        voiced = (conf > self.threshold) & (f0 >= fmin) & (f0 <= fmax)
        pitch = torch.where(voiced, f0, torch.zeros_like(f0))
        confidence = torch.clamp(conf / (2 * self.threshold), max=1.0) * voiced.float()
        return pitch[0], confidence[0]


def load_fcpe():
    from torchfcpe import spawn_bundled_infer_model

    return spawn_bundled_infer_model(device="cpu").eval()


def export(out: Path) -> Path:
    fcpe = load_fcpe()
    model = FcpeForPhone(fcpe).eval()
    audio = torch.randn(1, 16000) * 0.1
    fmin = torch.tensor(50.0)
    fmax = torch.tensor(1100.0)
    with torch.no_grad():
        torch.onnx.export(
            model, (audio, fmin, fmax), str(out),
            input_names=["audio", "fmin", "fmax"],
            output_names=["pitch", "confidence"],
            dynamic_axes={"audio": {1: "n"}, "pitch": {0: "t"}, "confidence": {0: "t"}},
            opset_version=17,
            dynamo=False,
        )
    return out


def check(out: Path):
    """내보낸 파일이 torchfcpe 원본과 같은 음높이를 내는지 확인합니다."""
    import onnxruntime as ort

    fcpe = load_fcpe()
    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
    sr = 16000
    rng = np.random.default_rng(0)
    for seconds, f in ((0.5, 140.0), (1.3, 230.0), (3.0, 310.0)):
        n = int(sr * seconds)
        t = np.arange(n) / sr
        hz = f * (1 + 0.05 * np.sin(2 * np.pi * 2 * t))  # 억양처럼 오르내림
        phase = 2 * np.pi * np.cumsum(hz) / sr
        wav = sum(np.sin(k * phase) / k for k in range(1, 12)) * 0.3
        wav[: n // 5] = rng.normal(0, 1e-3, n // 5)  # 앞부분은 무음
        wav = (wav / np.max(np.abs(wav)) * 0.5).astype(np.float32)
        pitch, conf = sess.run(None, {"audio": wav[None], "fmin": np.array(50, np.float32), "fmax": np.array(1100, np.float32)})
        assert pitch.shape[0] == n // 160 + 1, (pitch.shape, n)
        with torch.no_grad():
            ref = fcpe.infer(torch.from_numpy((wav / np.max(np.abs(wav))).astype(np.float32))[None, :, None], sr,
                             decoder_mode="local_argmax", threshold=THRESHOLD)[0, :, 0].numpy()
        both = (pitch > 0) & (ref > 0)
        voiced = both.mean()
        cents = np.abs(1200 * np.log2(pitch[both] / ref[both]))
        truth = np.interp(np.arange(len(pitch)) * 160 / sr, t, hz)
        expect = 1200 * np.abs(np.log2(pitch[both] / truth[both]))
        print(f"{seconds}s {f}Hz: frames={len(pitch)} 같이 유성={voiced:.2f} 원본과 차이 중앙값={np.median(cents):.2f}센트 "
              f"최대={np.max(cents):.1f} 정답과 차이 중앙값={np.median(expect):.1f}센트 무음부 유성={np.mean(pitch[: n // 5 // 160] > 0):.2f}")
        assert voiced > 0.6, "유성음을 너무 적게 찾음"
        assert np.median(cents) < 5, "원본 FCPE와 음높이가 다름"
        assert np.median(expect) < 40, "실제 음높이와 다름"
        assert conf[both].min() >= 0.5 - 1e-6
    print("✓ fcpe.onnx 확인 완료")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, default=Path("fcpe.onnx"))
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    export(a.out)
    print(f"✓ {a.out} ({a.out.stat().st_size / 1e6:.1f} MB)")
    if a.check:
        check(a.out)
