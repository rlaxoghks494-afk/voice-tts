from pathlib import Path

import numpy as np
import pytest

from voice_tts import audio
from voice_tts.engines import PassthroughConverter, SeedVCConverter
from voice_tts.streaming import StreamProcessor, float_to_pcm16, pcm16_to_float
from tests.conftest import tone


def test_seedvc_command(tmp_path):
    (tmp_path / "inference.py").write_text("")
    cmd = SeedVCConverter(tmp_path, diffusion_steps=10, python="py").build_command(
        Path("s.wav"), Path("r.wav"), Path("out"))
    assert cmd[:2] == ["py", str(tmp_path / "inference.py")]
    assert cmd[cmd.index("--diffusion-steps") + 1] == "10"


def test_seedvc_missing_repo(tmp_path):
    with pytest.raises(RuntimeError, match="Seed-VC"):
        SeedVCConverter(tmp_path / "nope").convert(tone(1.0), tmp_path / "r.wav")


def test_pcm_roundtrip():
    x = tone(0.1)
    assert np.allclose(pcm16_to_float(float_to_pcm16(x)), x, atol=1e-4)


def test_stream_passthrough_reconstructs_input(tmp_path):
    ref = audio.save(tmp_path / "ref.wav", tone(3.0))
    proc = StreamProcessor(PassthroughConverter(), ref, block_seconds=0.25, context_seconds=0.5)
    x = tone(2.0, 300.0)
    out = []
    for i in range(0, len(x), 1000):  # 앱처럼 작은 조각으로 전송
        out += proc.feed(x[i:i + 1000])
    out += proc.flush()
    y = np.concatenate(out)
    assert len(y) >= len(x)
    # 통과 엔진이면 크로스페이드 후에도 원음과 같아야 함
    assert np.allclose(y[: len(x)], x, atol=1e-5)


def test_stream_silence_outputs_zeros(tmp_path):
    ref = audio.save(tmp_path / "ref.wav", tone(3.0))

    class Boom(PassthroughConverter):
        def convert(self, source, reference):
            raise AssertionError("무음은 변환하지 않아야 함")

    proc = StreamProcessor(Boom(), ref, block_seconds=0.25)
    out = proc.feed(np.zeros(22050, np.float32))
    assert out and all(not b.any() for b in out)
