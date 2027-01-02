"""폰 앱에서 RVC v2 .pth를 바로 쓰기 위한 '계산 틀'(가중치 없는 ONNX)을 만듭니다. Applio 폴더 안에서 실행합니다.

.pth에는 학습된 숫자(가중치)만 있고 계산 방법이 없습니다. 그래서 같은 설정(32k·40k·48k)의 계산 방법만
담은 ONNX 틀을 미리 만들어 두고, 앱이 .pth에서 숫자를 꺼내 틀 옆 파일(voice.weights)에 순서대로 씁니다.
ONNX의 '외부 데이터' 기능이라 ONNX Runtime이 틀과 숫자 파일을 합쳐서 엽니다.

  python pth_templates.py --out templates          # 틀 3개 + 설명서(json)
  python pth_templates.py --out templates --check  # + 시험용 .pth와, 앱 변환 결과를 검사할 기준 파일

틀은 Applio의 onnx_exporter와 같은 방법(onnx_infer, weight norm 제거)으로 만들되, 숫자를 미리 계산해 합치는
최적화(constant folding, onnxslim)는 하지 않습니다. 그래야 틀 안의 숫자 이름이 .pth의 이름과 그대로 맞습니다.
(ONNX Runtime이 모델을 열 때 같은 최적화를 하므로 속도는 비슷합니다.)
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
import types
from pathlib import Path

sys.path.append(os.getcwd())

WEIGHTS = "voice.weights"
FEATS = 200


def config_for(sr: int) -> list:
    c = json.load(open(f"rvc/configs/{sr}.json"))
    d, m = c["data"], c["model"]
    return [
        d["filter_length"] // 2 + 1, 32, m["inter_channels"], m["hidden_channels"], m["filter_channels"],
        m["n_heads"], m["n_layers"], m["kernel_size"], m["p_dropout"], m["resblock"],
        m["resblock_kernel_sizes"], m["resblock_dilation_sizes"], m["upsample_rates"],
        m["upsample_initial_channel"], m["upsample_kernel_sizes"],
        1,  # 화자 수: 앱은 0번 화자만 쓰므로 1줄만 둡니다 (.pth의 0번 줄을 씁니다)
        m["gin_channels"], d["sample_rate"],
    ]


def build(config: list, state: dict | None = None):
    import torch
    from rvc.lib.algorithm.onnx import Encoder
    from rvc.lib.algorithm.synthesizers import Synthesizer
    from rvc.lib.tools.onnx_export import onnx_infer, strip_parametrizations

    net = Synthesizer(*config, use_f0=True, text_enc_hidden_dim=768, vocoder="HiFi-GAN")
    net.enc_p.encoder = Encoder(net.enc_p.encoder.hidden_channels, 768, 2, net.enc_p.encoder.n_layers, 3,
                                net.enc_p.encoder.drop.p)
    net.forward = types.MethodType(onnx_infer, net)
    if state is not None:
        net.load_state_dict(state, strict=False)
    else:
        # 틀용 가짜 숫자는 모두 다르게: 같은 값(LayerNorm의 1, 0 등)이면 ONNX 내보내기가 하나로 합쳐 이름이 사라집니다
        with torch.no_grad():
            for p in net.parameters():
                p.add_(torch.randn_like(p) * 1e-3)
    net.eval().float()
    net.remove_weight_norm()
    strip_parametrizations(net)
    del net.enc_q
    return net


def export(net, noise: bool) -> bytes:
    import torch

    args = (torch.rand(1, FEATS, 768), torch.LongTensor([FEATS]), torch.LongTensor([0]), torch.FloatTensor([1.0]),
            torch.randint(size=(1, FEATS), low=5, high=255), torch.rand(1, FEATS) * 200 + 100)
    names = ["phone", "phone_lengths", "sid", "rate", "pitch", "nsff0"]
    axes = {"phone": {0: "B", 1: "T"}, "phone_lengths": {0: "B"}, "sid": {0: "B"}, "rate": {0: "B"},
            "pitch": {0: "B", 1: "T"}, "nsff0": {0: "B", 1: "T"}}
    orig = torch.randn_like
    if not noise:  # 검사용: 무작위 소음을 빼야 결과를 숫자로 비교할 수 있습니다
        torch.randn_like = torch.zeros_like
    try:
        buf = io.BytesIO()
        torch.onnx.export(net, args, buf, do_constant_folding=False, opset_version=17, input_names=names,
                          output_names=["audio"], dynamic_axes=axes, dynamo=False)
        return buf.getvalue()
    finally:
        torch.randn_like = orig


def make_template(net, onnx_bytes: bytes, out_onnx: Path, out_json: Path, config: list):
    """가중치를 틀 밖(voice.weights)으로 빼고, 이름·모양·위치를 설명서(json)에 적습니다."""
    import onnx
    from onnx import TensorProto

    model = onnx.load_model_from_string(onnx_bytes)
    params = dict(net.state_dict())
    entries, offset = [], 0
    for t in model.graph.initializer:
        if t.name not in params:
            continue  # 계산에 쓰는 상수(모양 등)는 틀 안에 그대로 둡니다
        if t.data_type != TensorProto.FLOAT:
            raise SystemExit(f"float32가 아닌 가중치: {t.name}")
        n = 1
        for d in t.dims:
            n *= d
        length = n * 4
        entries.append({"name": t.name, "shape": list(t.dims), "offset": offset, "length": length})
        t.ClearField("raw_data")
        t.ClearField("float_data")
        t.data_location = TensorProto.EXTERNAL
        del t.external_data[:]
        for k, v in (("location", WEIGHTS), ("offset", str(offset)), ("length", str(length))):
            e = t.external_data.add()
            e.key, e.value = k, v
        offset += length
    missing = [k for k in params if k not in {e["name"] for e in entries}]
    # 틀에서 안 쓰는 가중치(예: 0번이 아닌 화자)는 괜찮지만, 계산에 필요한데 빠진 것은 안 됩니다
    used = set()
    for node in model.graph.node:
        used.update(node.input)
    need = [k for k in missing if k in used]
    if need:
        raise SystemExit(f"틀에서 이름이 바뀐 가중치가 있어요: {need[:5]}")
    onnx.save_model(model, str(out_onnx))
    out_json.write_text(json.dumps({"format": 1, "config": config, "weights": WEIGHTS, "total": offset,
                                    "tensors": entries}, ensure_ascii=False))
    return entries


def write_weights_py(net, entries, path: Path):
    """파이썬으로 같은 형식의 숫자 파일을 씁니다 (앱 변환 결과와 비교할 기준)."""
    import numpy as np

    sd = net.state_dict()
    with open(path, "wb") as f:
        for e in entries:
            f.write(sd[e["name"]].detach().cpu().numpy().astype("<f4").tobytes())


def main():
    import torch

    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    for sr in (32000, 40000, 48000):
        cfg = config_for(sr)
        torch.manual_seed(0)
        net = build(cfg)
        entries = make_template(net, export(net, noise=True), a.out / f"rvc_v2_{sr // 1000}k.onnx",
                                a.out / f"rvc_v2_{sr // 1000}k.json", cfg)
        print(f"✓ {sr // 1000}k 틀: 가중치 {len(entries)}개, {sum(e['length'] for e in entries) / 1e6:.1f} MB")

    if not a.check:
        return
    # 검사 준비: Applio 형식 그대로의 시험용 .pth (가중치 half, weight_g/weight_v 이름, 화자 3명)
    from rvc.lib.algorithm.synthesizers import Synthesizer

    chk = a.out.parent / "pth-check"
    chk.mkdir(parents=True, exist_ok=True)
    cfg = config_for(40000)
    cfg3 = list(cfg)
    cfg3[15] = 3
    torch.manual_seed(1)
    train_net = Synthesizer(*cfg3, use_f0=True, text_enc_hidden_dim=768, vocoder="HiFi-GAN")
    with torch.no_grad():
        for p in train_net.parameters():
            p.add_(torch.randn_like(p) * 0.02)
    state = {k: v.half() for k, v in train_net.state_dict().items() if "enc_q" not in k}
    state = {k.replace(".parametrizations.weight.original1", ".weight_v")
             .replace(".parametrizations.weight.original0", ".weight_g"): v for k, v in state.items()}
    cpt = {"weight": state, "config": cfg3, "epoch": 7, "sr": "40k", "f0": 1, "version": "v2",
           "model_name": "시험모델", "vocoder": "HiFi-GAN", "embedder_model": "contentvec"}
    torch.save(cpt, chk / "test.pth")
    # 기준: Applio 방식 그대로 불러온 모델의 가중치 (half → float), 0번 화자만
    loaded = torch.load(chk / "test.pth", map_location="cpu", weights_only=True)
    ref_state = {k: v.float() for k, v in loaded["weight"].items()}
    ref_state["emb_g.weight"] = ref_state["emb_g.weight"][:1]
    ref = build(cfg, ref_state)
    # 불러오기가 조용히 실패하지 않았는지 (weight_g/weight_v → 실제 가중치) 직접 계산해 확인
    sd = ref.state_dict()
    assert torch.equal(sd["enc_p.emb_phone.weight"], ref_state["enc_p.emb_phone.weight"]), "일반 가중치 불러오기 실패"
    g, v = ref_state["dec.ups.0.weight_g"], ref_state["dec.ups.0.weight_v"]
    assert torch.allclose(sd["dec.ups.0.weight"], torch._weight_norm(v, g, 0), atol=1e-5), "weight norm 불러오기 실패"
    entries = json.load(open(a.out / "rvc_v2_40k.json"))["tensors"]
    write_weights_py(ref, entries, chk / "expected.weights")
    # 소음 없는 틀(검사용)도 만들어, 앱이 쓴 숫자 파일로 실제 소리를 계산해 비교합니다
    make_template(ref, export(ref, noise=False), chk / "nonoise.onnx", chk / "nonoise.json", cfg)
    import shutil
    shutil.copy(a.out / "rvc_v2_40k.json", chk / "manifest.json")
    print("✓ 검사 준비:", chk)


if __name__ == "__main__":
    main()
