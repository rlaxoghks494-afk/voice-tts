"""오디오 읽기/쓰기와 간단한 전처리 (리샘플, 정규화, 무음 제거)."""

from __future__ import annotations

from math import gcd
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

TARGET_SR = 22050  # Seed-VC 실시간 모델 샘플레이트


def load(path: str | Path, sr: int = TARGET_SR) -> np.ndarray:
    """오디오 파일을 모노 float32로 읽고 sr로 리샘플합니다."""
    try:
        data, file_sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception:
        # mp3/m4a 등 soundfile이 못 읽는 형식은 librosa(ffmpeg)로 시도
        import librosa  # type: ignore

        data, file_sr = librosa.load(str(path), sr=None, mono=False)
        data = np.atleast_2d(data).T.astype(np.float32)
    mono = data.mean(axis=1)
    return resample(mono, file_sr, sr)


def resample(x: np.ndarray, sr_from: int, sr_to: int) -> np.ndarray:
    if sr_from == sr_to:
        return x.astype(np.float32)
    g = gcd(sr_from, sr_to)
    return resample_poly(x, sr_to // g, sr_from // g).astype(np.float32)


def save(path: str | Path, x: np.ndarray, sr: int = TARGET_SR) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), x, sr, subtype="PCM_16")
    return path


def normalize(x: np.ndarray, peak: float = 0.95) -> np.ndarray:
    m = float(np.max(np.abs(x))) if x.size else 0.0
    return x if m < 1e-6 else (x / m * peak).astype(np.float32)


def trim_silence(x: np.ndarray, sr: int = TARGET_SR, threshold_db: float = -40.0,
                 frame_ms: float = 20.0) -> np.ndarray:
    """앞뒤 무음과 긴(0.5초 넘는) 중간 무음을 잘라냅니다."""
    frame = max(1, int(sr * frame_ms / 1000))
    n = len(x) // frame
    if n == 0:
        return x
    frames = x[: n * frame].reshape(n, frame)
    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)
    voiced = 20 * np.log10(rms / (np.max(rms) + 1e-12)) > threshold_db
    if not voiced.any():
        return x[:0]
    keep = voiced.copy()
    max_gap = int(500 / frame_ms)
    # 짧은 쉼은 남겨서 자연스러운 억양을 유지
    gap = 0
    for i, v in enumerate(voiced):
        if v:
            if 0 < gap <= max_gap:
                keep[i - gap:i] = True
            gap = 0
        else:
            gap += 1
    first, last = np.argmax(keep), len(keep) - np.argmax(keep[::-1])
    keep[:first] = False
    keep[last:] = False
    return frames[keep].reshape(-1)


def duration(x: np.ndarray, sr: int = TARGET_SR) -> float:
    return len(x) / sr
