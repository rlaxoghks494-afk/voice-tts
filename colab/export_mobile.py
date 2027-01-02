"""학습한 RVC 모델을 폰용 ONNX 파일(voice, contentvec, index, swift)로 내보냅니다. Applio 폴더 안에서 실행합니다.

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


def collect_features(extracted: Path | None, wav_dir: Path | None) -> "np.ndarray":
    """인덱스에 넣을 내 목소리 특징(50프레임/초, 768차원)을 모읍니다.
    학습할 때 뽑아 둔 것(logs/<모델>/extracted)이 있으면 그대로 쓰고, 없으면 녹음에서 새로 뽑습니다."""
    import numpy as np

    if extracted and extracted.is_dir() and any(extracted.glob("*.npy")):
        arr = [np.load(p).reshape(-1, 768) for p in sorted(extracted.glob("*.npy"))]
        print(f"  학습 때 뽑아 둔 특징 사용: 파일 {len(arr)}개")
        return np.concatenate([a for a in arr if a.size], 0).astype(np.float32)
    if not wav_dir or not wav_dir.is_dir():
        raise SystemExit("인덱스를 만들 녹음을 찾지 못했어요. 1번 칸을 먼저 실행해 주세요.")
    import librosa
    import torch
    from rvc.lib.utils import load_embedding

    dev = "cuda" if torch.cuda.is_available() else "cpu"
    model = load_embedding("contentvec").to(dev).eval().float()
    out = []
    files = sorted(p for p in wav_dir.rglob("*") if p.suffix.lower() in (".wav", ".flac", ".mp3", ".m4a", ".ogg"))
    for k, f in enumerate(files, 1):
        print(f"  특징 뽑는 중 {k}/{len(files)}: {f.name}", flush=True)
        wav, _ = librosa.load(str(f), sr=16000, mono=True)
        peak = np.quantile(np.abs(wav), 0.999) if len(wav) else 0
        if peak <= 0:
            continue
        wav = (wav / peak * 0.95).astype(np.float32)
        for s in range(0, len(wav), 16000 * 30):
            seg = wav[s : s + 16000 * 30]
            if len(seg) < 16000:
                continue
            with torch.no_grad():
                feats = model(torch.from_numpy(seg)[None].to(dev))["last_hidden_state"][0].cpu().numpy()
            # 거의 무음인 프레임(20ms)은 빼서 숨소리·잡음이 인덱스에 덜 들어가게 합니다
            n = min(len(feats), len(seg) // 320)
            frame_rms = np.sqrt((seg[: n * 320].reshape(n, 320) ** 2).mean(1))
            keep = frame_rms > max(1e-3, 0.05 * np.quantile(frame_rms, 0.95))
            out.append(feats[:n][keep])
    del model
    if dev == "cuda":
        torch.cuda.empty_cache()
    print(f"  녹음 {len(files)}개에서 특징을 새로 뽑음", flush=True)
    if not out:
        raise SystemExit("녹음에서 목소리를 찾지 못했어요.")
    return np.concatenate(out, 0).astype(np.float32)


def export_index(out: Path, feats: "np.ndarray", n_clusters: int = 10000) -> Path:
    """학습 도구(Applio)의 KMeans 인덱스와 같은 방식: 특징을 최대 1만 개 묶음으로 줄이고,
    변환할 때 가장 가까운 8개를 (1/거리²) 가중치로 섞습니다. faiss 대신 ONNX 계산으로 폰에서 돌립니다."""
    from multiprocessing import cpu_count

    import numpy as np
    import torch

    rng = np.random.default_rng(0)
    feats = feats[rng.permutation(len(feats))]
    if len(feats) > n_clusters:
        from sklearn.cluster import MiniBatchKMeans

        print(f"  특징 {len(feats)}개를 묶는 중 (몇 분 걸려요)", flush=True)
        centers = MiniBatchKMeans(n_clusters=n_clusters, batch_size=256 * cpu_count(), compute_labels=False,
                                  init="random", random_state=0, n_init=1).fit(feats).cluster_centers_
    else:
        centers = feats
    centers = torch.from_numpy(np.asarray(centers, np.float32))
    print(f"  인덱스: 특징 {len(feats)}개 -> 묶음 {len(centers)}개")

    class Index(torch.nn.Module):
        def __init__(self, c):
            super().__init__()
            self.register_buffer("c", c)
            self.register_buffer("c2", (c * c).sum(1))

        def forward(self, feats, rate):
            x = feats[0]                                                     # [T, 768]
            d = (x * x).sum(1, keepdim=True) - 2 * x @ self.c.T + self.c2    # [T, N] 거리²
            d = torch.clamp(d, min=1e-6)
            score, ix = torch.topk(d, 8, dim=1, largest=False)
            w = (1.0 / score) ** 2
            w = w / w.sum(1, keepdim=True)
            got = (self.c[ix] * w.unsqueeze(2)).sum(1)                       # [T, 768]
            return (got * rate + x * (1 - rate)).unsqueeze(0)

    path = out / "index.onnx"
    with torch.no_grad():
        torch.onnx.export(
            Index(centers), (torch.randn(1, 50, centers.shape[1]), torch.tensor([0.5])), str(path),
            input_names=["feats", "rate"], output_names=["mixed"],
            dynamic_axes={"feats": {1: "T"}, "mixed": {1: "T"}}, opset_version=17, dynamo=False,
            do_constant_folding=False,  # 켜면 묶음 표가 전치본까지 두 번 저장돼 크기가 2배가 됩니다
        )
    return path


def export_voice(pth: Path, out: Path) -> dict:
    import torch
    from rvc.lib.tools.onnx_export import onnx_exporter

    # 내보내기 도구는 실패해도 오류를 내지 않아서, 새로 만든 파일이 있는지 보고 예전 파일과 바꿉니다
    made = out / "voice_new.onnx"
    made.unlink(missing_ok=True)
    msg = onnx_exporter(str(pth), str(made), is_half=False, device="cpu")
    if not made.exists():
        raise SystemExit(f"voice.onnx를 만들지 못했어요: {msg}")
    os.replace(made, out / "voice.onnx")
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
    ap.add_argument("--extracted", type=Path, help="학습 때 뽑은 특징 폴더 (logs/<모델>/extracted)")
    ap.add_argument("--wav-dir", type=Path, help="특징 폴더가 없을 때 쓸 녹음 폴더")
    ap.add_argument("--no-index", action="store_true")
    ap.add_argument("--only-index", action="store_true", help="index.onnx만 만들기 (나머지는 이미 있을 때)")
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    if args.only_index:
        export_index(args.out, collect_features(args.extracted, args.wav_dir))
        print(f"✓ index.onnx: {(args.out / 'index.onnx').stat().st_size / 1e6:.1f} MB")
        return

    meta = export_voice(args.pth, args.out)
    if meta["embedder"] not in ("contentvec", "None", None):
        raise SystemExit(f"contentvec으로 학습한 모델만 지원합니다 (지금: {meta['embedder']}).")
    print("✓ voice.onnx")
    export_contentvec(args.out, quantize=args.quantize)
    print("✓ contentvec.onnx")
    if not args.no_index:
        export_index(args.out, collect_features(args.extracted, args.wav_dir))
        print("✓ index.onnx")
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
