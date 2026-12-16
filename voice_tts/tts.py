"""글자 → 내 목소리.

1) 기본 TTS 목소리로 문장을 읽고  2) 그 음성을 내 목소리로 변환합니다.
그래서 목소리 복제 모델은 Seed-VC 하나만 쓰고, 기본 TTS는 쉽게 바꿀 수 있습니다.
"""

from __future__ import annotations

import asyncio
import tempfile
from abc import ABC, abstractmethod
from pathlib import Path

import numpy as np

from . import audio
from .engines.base import VoiceConverter


class BaseTTS(ABC):
    @abstractmethod
    def synthesize(self, text: str) -> np.ndarray:
        """22050Hz 모노 float32 음성을 돌려줍니다."""


class EdgeTTS(BaseTTS):
    """Microsoft Edge 온라인 TTS (edge-tts 패키지). 한국어 품질이 좋고 GPU가 필요 없습니다."""

    def __init__(self, voice: str = "ko-KR-SunHiNeural"):
        self.voice = voice

    def synthesize(self, text: str) -> np.ndarray:
        import edge_tts  # type: ignore

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "tts.mp3"

            async def run() -> None:
                await edge_tts.Communicate(text, self.voice).save(str(out))

            asyncio.run(run())
            return audio.load(out)


def speak_as(text: str, reference: Path, base_tts: BaseTTS, converter: VoiceConverter) -> np.ndarray:
    text = text.strip()
    if not text:
        raise ValueError("읽을 문장을 입력해 주세요.")
    return audio.normalize(converter.convert(base_tts.synthesize(text), reference))
