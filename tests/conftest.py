import numpy as np
import pytest

from voice_tts import audio


def tone(seconds: float, freq: float = 220.0, sr: int = audio.TARGET_SR) -> np.ndarray:
    t = np.arange(int(seconds * sr)) / sr
    return (0.5 * np.sin(2 * np.pi * freq * t)).astype(np.float32)


@pytest.fixture
def voice_files(tmp_path):
    """무음이 섞인 가짜 '목소리' 녹음 2개."""
    paths = []
    for i, f in enumerate((180.0, 240.0)):
        x = np.concatenate([np.zeros(11025, np.float32), tone(3.0, f), np.zeros(11025, np.float32)])
        paths.append(audio.save(tmp_path / f"rec{i}.wav", x, sr=44100 if i else audio.TARGET_SR))
    return paths
