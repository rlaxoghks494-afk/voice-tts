"""Seed-VC (https://github.com/Plachtaa/seed-vc) 제로샷 목소리 변환.

학습 없이 1~30초 기준 음성만으로 목소리를 복제합니다. Seed-VC 저장소를 클론해 두고
SEED_VC_DIR 환경 변수로 위치를 알려 주세요. 첫 실행 때 모델이 자동으로 내려받아집니다.
"""

from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

from .. import audio
from .base import VoiceConverter


class SeedVCConverter(VoiceConverter):
    def __init__(self, repo_dir: Path, diffusion_steps: int = 25, python: str | None = None,
                 fp16: bool = True, timeout: float = 600):
        self.repo_dir = Path(repo_dir)
        self.diffusion_steps = diffusion_steps
        self.python = python or sys.executable
        self.fp16 = fp16
        self.timeout = timeout

    def _check(self) -> Path:
        script = self.repo_dir / "inference.py"
        if not script.exists():
            raise RuntimeError(
                f"Seed-VC를 찾지 못했습니다: {script}\n"
                "git clone https://github.com/Plachtaa/seed-vc 후 SEED_VC_DIR을 지정해 주세요."
            )
        return script

    def build_command(self, source: Path, reference: Path, out_dir: Path) -> list[str]:
        return [
            self.python, str(self._check()),
            "--source", str(source),
            "--target", str(reference),
            "--output", str(out_dir),
            "--diffusion-steps", str(self.diffusion_steps),
            "--fp16", str(self.fp16),
        ]

    def convert(self, source: np.ndarray, reference: Path) -> np.ndarray:
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            src = audio.save(tmp / "source.wav", source)
            out_dir = tmp / "out"
            out_dir.mkdir()
            proc = subprocess.run(
                self.build_command(src, Path(reference).resolve(), out_dir),
                cwd=self.repo_dir, capture_output=True, text=True, timeout=self.timeout,
            )
            outputs = sorted(out_dir.glob("vc_*.wav"))
            if proc.returncode != 0 or not outputs:
                raise RuntimeError(f"Seed-VC 변환 실패:\n{proc.stderr[-2000:]}")
            return audio.load(outputs[0])
