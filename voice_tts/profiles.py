"""내 목소리 프로필: 녹음/파일 여러 개를 모아 기준 음성(reference.wav)을 만듭니다."""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from . import audio

# Seed-VC는 1~30초 기준 음성을 씁니다. 너무 길면 느려지고 앞부분만 쓰입니다.
MIN_SECONDS = 3.0
MAX_SECONDS = 25.0


@dataclass
class Profile:
    name: str
    path: Path
    seconds: float
    sources: list[str]

    @property
    def reference(self) -> Path:
        return self.path / "reference.wav"


def _safe_name(name: str) -> str:
    name = name.strip()
    if not name or not re.fullmatch(r"[\w\- ]+", name):
        raise ValueError("프로필 이름은 글자, 숫자, 공백, -, _ 만 쓸 수 있습니다.")
    return name


class ProfileStore:
    def __init__(self, root: Path):
        self.root = Path(root)

    def create(self, name: str, sources: list[str | Path]) -> Profile:
        """녹음/음성 파일들로 프로필을 만들거나 덮어씁니다."""
        name = _safe_name(name)
        if not sources:
            raise ValueError("목소리 파일이나 녹음을 하나 이상 넣어 주세요.")
        pieces = []
        for src in sources:
            x = audio.trim_silence(audio.normalize(audio.load(src)))
            if x.size:
                pieces.append(x)
        if not pieces:
            raise ValueError("파일에서 목소리를 찾지 못했습니다. 조용한 곳에서 다시 녹음해 주세요.")
        gap = np.zeros(int(0.2 * audio.TARGET_SR), dtype=np.float32)
        joined = np.concatenate([p for x in pieces for p in (x, gap)])[: -len(gap)]
        joined = joined[: int(MAX_SECONDS * audio.TARGET_SR)]
        seconds = audio.duration(joined)
        if seconds < MIN_SECONDS:
            raise ValueError(
                f"목소리가 {seconds:.1f}초뿐입니다. 최소 {MIN_SECONDS:.0f}초, 10~20초를 권장합니다."
            )
        path = self.root / name
        audio.save(path / "reference.wav", audio.normalize(joined))
        profile = Profile(name=name, path=path, seconds=round(seconds, 2),
                          sources=[Path(s).name for s in sources])
        meta = {k: v for k, v in asdict(profile).items() if k != "path"}
        (path / "profile.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")
        return profile

    def get(self, name: str) -> Profile:
        path = self.root / _safe_name(name)
        meta_file = path / "profile.json"
        if not meta_file.exists():
            raise KeyError(f"'{name}' 프로필이 없습니다.")
        meta = json.loads(meta_file.read_text("utf-8"))
        return Profile(path=path, **meta)

    def list(self) -> list[Profile]:
        if not self.root.exists():
            return []
        return [self.get(p.name) for p in sorted(self.root.iterdir())
                if (p / "profile.json").exists()]

    def delete(self, name: str) -> None:
        import shutil

        profile = self.get(name)
        shutil.rmtree(profile.path)
