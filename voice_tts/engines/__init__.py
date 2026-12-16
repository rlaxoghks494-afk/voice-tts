"""목소리 변환 엔진."""

from __future__ import annotations

from ..config import Settings
from .base import VoiceConverter
from .passthrough import PassthroughConverter
from .seedvc import SeedVCConverter


def get_converter(settings: Settings) -> VoiceConverter:
    if settings.engine == "passthrough":
        return PassthroughConverter()
    if settings.engine == "seedvc":
        return SeedVCConverter(settings.seed_vc_dir, diffusion_steps=settings.diffusion_steps)
    raise ValueError(f"알 수 없는 엔진: {settings.engine}")


__all__ = ["VoiceConverter", "PassthroughConverter", "SeedVCConverter", "get_converter"]
