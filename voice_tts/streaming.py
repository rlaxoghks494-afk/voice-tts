"""실시간 변환용 스트림 처리기.

앱이 마이크 소리를 작은 조각(PCM16)으로 계속 보내면, 일정 길이(block)가 모일 때마다
앞쪽 문맥과 함께 변환하고, 조각 경계는 크로스페이드로 부드럽게 이어 붙여 돌려줍니다.
지연 시간 ≈ block_seconds + 변환 시간 + 네트워크.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from .audio import TARGET_SR
from .engines.base import VoiceConverter


def pcm16_to_float(data: bytes) -> np.ndarray:
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


def float_to_pcm16(x: np.ndarray) -> bytes:
    return (np.clip(x, -1.0, 1.0) * 32767).astype("<i2").tobytes()


class StreamProcessor:
    def __init__(self, converter: VoiceConverter, reference: Path, sr: int = TARGET_SR,
                 block_seconds: float = 0.5, context_seconds: float = 1.0,
                 crossfade_seconds: float = 0.05, silence_rms: float = 0.005):
        self.converter = converter
        self.reference = Path(reference)
        self.sr = sr
        self.block = int(block_seconds * sr)
        self.context = int(context_seconds * sr)
        self.fade = int(crossfade_seconds * sr)
        self.silence_rms = silence_rms
        self._pending = np.zeros(0, dtype=np.float32)
        self._history = np.zeros(0, dtype=np.float32)
        self._tail: np.ndarray | None = None  # 이전 블록 끝부분 (크로스페이드용)

    def feed(self, chunk: np.ndarray) -> list[np.ndarray]:
        """새 입력을 넣고, 완성된 출력 블록들을 돌려줍니다."""
        self._pending = np.concatenate([self._pending, chunk.astype(np.float32)])
        out = []
        while len(self._pending) >= self.block:
            block, self._pending = self._pending[: self.block], self._pending[self.block:]
            out.append(self._process(block))
        return out

    def flush(self) -> list[np.ndarray]:
        out = []
        if len(self._pending):
            pad = np.zeros(self.block - len(self._pending), dtype=np.float32)
            out.append(self._process(np.concatenate([self._pending, pad]), gate=False))
            self._pending = np.zeros(0, dtype=np.float32)
        if self._tail is not None:
            out.append(self._tail)
            self._tail = None
        return out

    def _process(self, block: np.ndarray, gate: bool = True) -> np.ndarray:
        window = np.concatenate([self._history, block])
        self._history = window[-self.context:] if self.context else np.zeros(0, np.float32)
        if gate and np.sqrt(np.mean(block ** 2)) < self.silence_rms:
            # 말 안 할 땐 변환하지 않고 무음 (이전 블록 끝은 그대로 이어 줌)
            head = self._tail if self._tail is not None else np.zeros(self.fade, np.float32)
            converted = np.concatenate([head, np.zeros(len(block), dtype=np.float32)])
        else:
            full = self.converter.convert(window, self.reference)
            full = _fit_length(full, len(window))
            # 이번 블록 + 크로스페이드용 여분(앞쪽 문맥 끝에서 가져옴)
            start = len(window) - len(block) - self.fade
            if start < 0:
                full = np.concatenate([np.zeros(-start, np.float32), full])
                start = 0
            converted = full[start:]
        head, body = converted[: self.fade], converted[self.fade:]
        if self._tail is not None and self.fade:
            ramp = np.linspace(0.0, 1.0, self.fade, dtype=np.float32)
            head = self._tail * (1 - ramp) + head * ramp
            result = np.concatenate([head, body[:-self.fade]])
        else:
            result = body[:-self.fade] if self.fade else body
        self._tail = body[-self.fade:] if self.fade else None
        return result.astype(np.float32)


def _fit_length(x: np.ndarray, n: int) -> np.ndarray:
    if len(x) >= n:
        return x[:n]
    return np.concatenate([x, np.zeros(n - len(x), dtype=np.float32)])
