"""폰 앱과 똑같은 순서로 ONNX 모델 3개를 돌리는 기준 구현.

Colab에서 내보낸 모델이 폰에서 제대로 돌지 미리 확인하는 데 쓰고,
앱(mobile/src/voice/)은 이 파일의 계산을 그대로 옮긴 것입니다.

  contentvec.onnx : 16kHz 음성 -> 말 내용 특징 (50프레임/초, 768차원)
  swift.onnx      : 16kHz 음성 -> 음높이(F0) (16ms 간격)
  voice.onnx      : 특징 + 음높이 -> 내 목소리 음성 (voice.json의 sr)
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np

SR_16K = 16000
FRAME_HOP = 160          # RVC 프레임 간격 (16kHz에서 10ms)
SWIFT_HOP = 256          # SWIFT 프레임 간격 (16ms)
F0_MIN, F0_MAX = 50.0, 1100.0
F0_MEL_MIN = 1127 * np.log(1 + F0_MIN / 700)
F0_MEL_MAX = 1127 * np.log(1 + F0_MAX / 700)
VOICED_THRESHOLD = 0.5


def f0_to_coarse(f0: np.ndarray) -> np.ndarray:
    """Hz 음높이를 RVC가 쓰는 1~255 정수 단계로 바꿉니다."""
    mel = 1127 * np.log(1 + f0 / 700)
    voiced = mel > 0
    mel[voiced] = (mel[voiced] - F0_MEL_MIN) * 254 / (F0_MEL_MAX - F0_MEL_MIN) + 1
    mel = np.clip(mel, 1, 255)
    return np.rint(mel).astype(np.int64)


def repair_subharmonics(pitch: np.ndarray, confidence: np.ndarray, frame_period: float = SWIFT_HOP / SR_16K):
    """SWIFT가 가끔 한 옥타브(또는 1/3) 낮게 잡는 구간을 바로잡습니다. Applio Swift.py와 같은 규칙."""
    pitch = np.asarray(pitch, np.float64)
    confidence = np.asarray(confidence, np.float64)
    corrected = pitch.copy()
    repaired = np.zeros(len(pitch), bool)
    i = 1
    while i < len(pitch) - 1:
        a, b = pitch[i - 1], pitch[i]
        if not (np.isfinite(a) and np.isfinite(b)) or a <= 0 or b <= 0:
            i += 1
            continue
        if confidence[i - 1] < 0.5 or not 0.3 <= confidence[i] < 0.95:
            i += 1
            continue
        ratio = a / b
        factor = min((2, 3), key=lambda v: abs(np.log2(ratio / v)))
        if abs(1200 * np.log2(ratio / factor)) > 100:
            i += 1
            continue
        j = i
        while j < len(pitch) and (j - i) * frame_period < 1.0:
            if not np.isfinite(pitch[j]) or pitch[j] <= 0 or not 0.3 <= confidence[j] < 0.95:
                break
            prev = pitch[i - 1] if j == i else pitch[j - 1] * factor
            if abs(1200 * np.log2(pitch[j] * factor / prev)) > 100:
                break
            j += 1
        if j > i and j < len(pitch) and np.isfinite(pitch[j]) and pitch[j] > 0 and confidence[j] >= 0.5:
            ret = abs(1200 * np.log2(pitch[j] / (pitch[j - 1] * factor)))
            anc = abs(1200 * np.log2(pitch[j] / pitch[i - 1]))
            if ret <= 100 and anc <= 150:
                corrected[i:j] *= factor
                repaired[i:j] = True
                i = j + 1
                continue
        i += 1
    repaired &= (corrected >= F0_MIN) & (corrected <= F0_MAX)
    pitch = np.where(repaired, corrected, pitch)
    confidence = np.where(repaired, np.maximum(confidence, VOICED_THRESHOLD), confidence)
    return pitch, confidence


def align_f0(pitch: np.ndarray, confidence: np.ndarray, n_frames: int,
             threshold: float = VOICED_THRESHOLD) -> np.ndarray:
    """16ms 간격 SWIFT 결과를 10ms 간격 n_frames개로 맞춥니다. 무성음은 0."""
    if n_frames <= 0:
        return np.zeros(0, np.float32)
    src_t = np.arange(len(pitch)) * (SWIFT_HOP / SR_16K)
    dst_t = np.arange(n_frames) * (FRAME_HOP / SR_16K)
    voiced = (confidence >= threshold) & np.isfinite(pitch) & (pitch > 0)
    if not voiced.any():
        return np.zeros(n_frames, np.float32)
    conf = np.interp(dst_t, src_t, confidence, left=0.0, right=0.0)
    out = np.exp2(np.interp(dst_t, src_t[voiced], np.log2(pitch[voiced])))
    out[conf < threshold] = 0.0
    return out.astype(np.float32)


def repeat_frames(feats: np.ndarray) -> np.ndarray:
    """[1, T, C] 특징을 시간축으로 2배 (50fps -> 100fps)."""
    return np.repeat(feats, 2, axis=1)


class OnnxVoice:
    def __init__(self, model_dir: str | Path, providers=("CPUExecutionProvider",)):
        import onnxruntime as ort

        d = Path(model_dir)
        self.meta = json.loads((d / "voice.json").read_text("utf-8"))
        self.sr = int(self.meta["sr"])
        opts = ort.SessionOptions()
        self.vec = ort.InferenceSession(str(d / "contentvec.onnx"), opts, providers=list(providers))
        self.f0 = ort.InferenceSession(str(d / "swift.onnx"), opts, providers=list(providers))
        self.voice = ort.InferenceSession(str(d / "voice.onnx"), opts, providers=list(providers))
        idx = d / "index.onnx"
        self.index = ort.InferenceSession(str(idx), opts, providers=list(providers)) if idx.exists() else None

    def pitch(self, wav16k: np.ndarray, n_frames: int, semitones: float = 0.0) -> np.ndarray:
        pitch, conf = self.f0.run(["pitch", "confidence"], {
            "audio": wav16k[None, :].astype(np.float32),
            "fmin": np.asarray(F0_MIN, np.float32),
            "fmax": np.asarray(F0_MAX, np.float32),
        })
        pitch, conf = pitch[0].astype(np.float64), conf[0].astype(np.float64)
        n = len(conf)
        if len(wav16k) >= SWIFT_HOP:
            hops = wav16k[: n * SWIFT_HOP].reshape(n, SWIFT_HOP)
            conf[np.abs(hops).max(axis=1) < 1e-3] = 0.0
        pitch, conf = repair_subharmonics(pitch, conf)
        return align_f0(pitch, conf, n_frames) * np.float32(2 ** (semitones / 12))

    def convert(self, wav16k: np.ndarray, semitones: float = 0.0, tail_rate: float = 1.0,
                index_rate: float = 0.5) -> np.ndarray:
        """16kHz 모노 float32 -> 내 목소리 (self.sr). tail_rate<1이면 뒤쪽 그 비율만 만듭니다."""
        wav16k = np.asarray(wav16k, np.float32)
        feats = self.vec.run(None, {"audio": wav16k[None, :]})[0]
        if self.index is not None and index_rate > 0:
            # 내 녹음에서 가장 가까운 소리 조각을 섞어 더 닮게 (Applio index_rate와 같음)
            feats = self.index.run(None, {"feats": feats.astype(np.float32),
                                          "rate": np.array([index_rate], np.float32)})[0]
        feats = repeat_frames(feats).astype(np.float32)
        t = feats.shape[1]
        f0 = self.pitch(wav16k, t, semitones)
        audio = self.voice.run(None, {
            "phone": feats,
            "phone_lengths": np.array([t], np.int64),
            "sid": np.array([0], np.int64),
            "rate": np.array([tail_rate], np.float32),
            "pitch": f0_to_coarse(f0.copy())[None, :],
            "nsff0": f0[None, :],
        })[0]
        return np.asarray(audio, np.float32).reshape(-1)
