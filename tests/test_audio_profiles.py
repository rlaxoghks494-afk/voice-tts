import numpy as np
import pytest

from voice_tts import audio
from voice_tts.profiles import ProfileStore
from tests.conftest import tone


def test_trim_silence_removes_edges():
    x = np.concatenate([np.zeros(22050, np.float32), tone(1.0), np.zeros(22050, np.float32)])
    y = audio.trim_silence(x)
    assert 0.9 < audio.duration(y) < 1.1


def test_resample_length():
    x = tone(1.0, sr=44100)
    assert len(audio.resample(x, 44100, 22050)) == 22050


def test_create_and_list_profile(tmp_path, voice_files):
    store = ProfileStore(tmp_path / "profiles")
    p = store.create("하린", voice_files)
    assert p.reference.exists()
    assert 5.3 < p.seconds < 7.0  # 3초 + 3초 + 사이 0.2초
    assert [q.name for q in store.list()] == ["하린"]
    assert store.get("하린").sources == ["rec0.wav", "rec1.wav"]
    store.delete("하린")
    assert store.list() == []


def test_profile_too_short(tmp_path):
    f = audio.save(tmp_path / "short.wav", tone(1.0))
    with pytest.raises(ValueError, match="최소"):
        ProfileStore(tmp_path / "p").create("a", [f])


@pytest.mark.parametrize("bad", ["", "../x", "a/b"])
def test_profile_bad_name(tmp_path, voice_files, bad):
    with pytest.raises(ValueError):
        ProfileStore(tmp_path).create(bad, voice_files)
