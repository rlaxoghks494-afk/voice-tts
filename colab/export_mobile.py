"""학습한 RVC 모델을 폰용 ONNX 파일 4개로 내보냅니다. Applio 폴더 안에서 실행합니다.

  python export_mobile.py --pth logs/내목소리/내목소리.pth --out /content/drive/MyDrive/voice-tts/model
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import urllib.request
from pathlib import Path

sys.path.append(os.getcwd())

SWIFT_URL = "https://huggingface.co/IAHispano/Applio/resolve/main/Resources/predictors/swift.onnx"


def export_contentvec(out: Path, quantize: bool) -> Path:
    import torch
    from rvc.lib.utils import load_embedding

    model = load_embedding("contentvec").eval().float()

    class Wrap(torch.nn.Module):
        def __init__(self, m):
            super().__init__()
            self.m = m

        def forward(self, audio):
            return self.m(audio)["last_hidden_state"]

    raw = out / "contentvec_fp32.onnx"
    with torch.no_grad():
        torch.onnx.export(
            Wrap(model), (torch.randn(1, 16000),), str(raw),
            input_names=["audio"], output_names=["feats"],
            dynamic_axes={"audio": {1: "N"}, "feats": {1: "T"}},
            opset_version=17, do_constant_folding=True, dynamo=False,
        )
    final = out / "contentvec.onnx"
    if quantize:
        # 가중치를 8비트로 줄여 크기 1/4, 폰 CPU에서 더 빠르게
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(str(raw), str(final), weight_type=QuantType.QInt8)
        raw.unlink()
    else:
        raw.rename(final)
    return final


def export_voice(pth: Path, out: Path) -> dict:
    import torch
    from rvc.lib.tools.onnx_export import onnx_exporter

    onnx_exporter(str(pth), str(out / "voice.onnx"), is_half=False, device="cpu")
    cpt = torch.load(str(pth), map_location="cpu", weights_only=True)
    if not cpt.get("f0", 1):
        raise SystemExit("음높이(f0) 없이 학습된 모델은 지원하지 않습니다.")
    return {
        "name": cpt.get("model_name", pth.stem),
        "sr": int(cpt["config"][-1]),
        "version": cpt.get("version", "v2"),
        "embedder": cpt.get("embedder_model", "contentvec"),
        "epoch": cpt.get("epoch"),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pth", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    # 8비트 압축은 말 분석 결과를 망가뜨려 소리가 뭉개졌습니다(진단 C). 기본은 압축하지 않습니다.
    ap.add_argument("--quantize", action="store_true")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    meta = export_voice(args.pth, args.out)
    if meta["embedder"] not in ("contentvec", "None", None):
        raise SystemExit(f"contentvec으로 학습한 모델만 지원합니다 (지금: {meta['embedder']}).")
    print("✓ voice.onnx")
    export_contentvec(args.out, quantize=args.quantize)
    print("✓ contentvec.onnx")
    swift_local = Path("rvc/models/predictors/swift.onnx")
    if swift_local.exists():
        shutil.copy(swift_local, args.out / "swift.onnx")
    else:
        urllib.request.urlretrieve(SWIFT_URL, args.out / "swift.onnx")
    print("✓ swift.onnx")
    meta["format"] = 1
    (args.out / "voice.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")
    print("✓ voice.json")
    for f in sorted(args.out.iterdir()):
        print(f"  {f.name}: {f.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
