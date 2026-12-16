"""앱 설정. 환경 변수로 바꿀 수 있습니다."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _env_path(name: str, default: str) -> Path:
    return Path(os.environ.get(name, default)).expanduser()


@dataclass
class Settings:
    # 등록한 목소리 프로필이 저장되는 폴더
    data_dir: Path = field(default_factory=lambda: _env_path("VOICE_TTS_DATA", "~/.voice-tts"))
    # 목소리 변환 엔진: "seedvc"(실제 변환) 또는 "passthrough"(테스트용, 소리를 그대로 통과)
    engine: str = field(default_factory=lambda: os.environ.get("VOICE_TTS_ENGINE", "seedvc"))
    # Seed-VC 저장소를 클론한 폴더 (https://github.com/Plachtaa/seed-vc)
    seed_vc_dir: Path = field(default_factory=lambda: _env_path("SEED_VC_DIR", "./third_party/seed-vc"))
    # 변환 품질 (높을수록 느리고 좋음). 파일 변환 25, 실시간 4~10 권장
    diffusion_steps: int = field(default_factory=lambda: int(os.environ.get("VOICE_TTS_STEPS", "25")))
    # 기본 TTS 목소리 (edge-tts 목소리 이름). 이 목소리로 읽은 뒤 내 목소리로 변환합니다.
    base_tts_voice: str = field(default_factory=lambda: os.environ.get("VOICE_TTS_BASE_VOICE", "ko-KR-SunHiNeural"))

    @property
    def profiles_dir(self) -> Path:
        return self.data_dir / "profiles"

    @property
    def outputs_dir(self) -> Path:
        return self.data_dir / "outputs"


def get_settings() -> Settings:
    return Settings()
