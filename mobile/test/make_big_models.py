"""실제와 같은 크기·구조의 테스트 모델을 만듭니다 (가상 폰 자동 테스트용, 가중치는 무작위).

  contentvec.onnx : HuBERT base 구조(실제 contentvec과 같음) -> 8비트로 줄임, Colab과 같은 방법
  voice.onnx      : 작은 가짜 모델 + 110MB짜리 가중치 (파일 크기와 메모리만 실제와 같게)

  python test/make_big_models.py test/fixtures
"""
import sys
from pathlib import Path

import numpy as np
import onnx
import torch
from onnx import numpy_helper as nh, helper as h
from onnxruntime.quantization import QuantType, quantize_dynamic
from transformers import HubertConfig, HubertModel

out = Path(sys.argv[1])


class Wrap(torch.nn.Module):
    def __init__(self, m):
        super().__init__()
        self.m = m

    def forward(self, audio):
        return self.m(audio)["last_hidden_state"]


torch.manual_seed(0)
model = HubertModel(HubertConfig()).eval()
raw = out / "contentvec_fp32.onnx"
with torch.no_grad():
    torch.onnx.export(Wrap(model), (torch.randn(1, 16000),), str(raw), input_names=["audio"], output_names=["feats"],
                      dynamic_axes={"audio": {1: "N"}, "feats": {1: "T"}}, opset_version=17,
                      do_constant_folding=True, dynamo=False)
quantize_dynamic(str(raw), str(out / "contentvec.onnx"), weight_type=QuantType.QInt8)
raw.unlink()

# voice: 가짜 모델에 쓰지 않는 큰 가중치를 붙이되, 결과에 0을 곱해 더해서 지워지지 않게 합니다.
m = onnx.load(str(out / "voice.onnx"))
g = m.graph
g.initializer.append(nh.from_array(np.random.default_rng(0).standard_normal(27_500_000).astype(np.float32), "bigw"))
g.initializer.append(nh.from_array(np.array(0.0, np.float32), "zero"))
old_out = g.output[0].name
for n in g.node:
    for i, o in enumerate(n.output):
        if o == old_out:
            n.output[i] = "audio_base"
g.node.extend([
    h.make_node("ReduceMean", ["bigw"], ["bm"], keepdims=0),
    h.make_node("Mul", ["bm", "zero"], ["bz"]),
    h.make_node("Add", ["audio_base", "bz"], [old_out]),
])
onnx.save(m, str(out / "voice.onnx"))
for p in sorted(out.iterdir()):
    print(p.name, round(p.stat().st_size / 1e6, 1), "MB")
