from __future__ import annotations

from pathlib import Path

import numpy as np

from .base import VoiceConverter


class PassthroughConverter(VoiceConverter):
    """GPU 없이 앱 흐름을 시험할 때 쓰는 엔진. 소리를 바꾸지 않고 그대로 돌려줍니다."""

    def convert(self, source: np.ndarray, reference: Path) -> np.ndarray:
        if not Path(reference).exists():
            raise FileNotFoundError(reference)
        return source.astype(np.float32).copy()
