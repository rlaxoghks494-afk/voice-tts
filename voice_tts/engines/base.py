from __future__ import annotations

from abc import ABC, abstractmethod
from pathlib import Path

import numpy as np


class VoiceConverter(ABC):
    """source 음성의 말 내용과 억양은 그대로 두고, 음색을 reference 목소리로 바꿉니다.

    입력과 출력은 모두 22050Hz 모노 float32 배열입니다.
    """

    @abstractmethod
    def convert(self, source: np.ndarray, reference: Path) -> np.ndarray: ...
