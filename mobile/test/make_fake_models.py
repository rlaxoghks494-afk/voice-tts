"""엔진 배선 테스트용 아주 작은 가짜 ONNX 모델 3개를 만듭니다 (실제 모델과 입출력 이름·모양만 같음).

  python test/make_fake_models.py test/fixtures
"""
import sys
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto as TP, helper as h, numpy_helper as nh

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
C = lambda name, arr: nh.from_array(np.asarray(arr), name)


def save(graph, name):
    m = h.make_model(graph, opset_imports=[h.make_opsetid("", 17)])
    m.ir_version = 8
    onnx.checker.check_model(m)
    onnx.save(m, str(out / name))


# contentvec: audio[1,N] -> feats[1,T,768], T = N // 320 (50fps)
rng = np.random.default_rng(0)
save(h.make_graph([
    h.make_node("Unsqueeze", ["audio", "ax1"], ["a3"]),
    h.make_node("Conv", ["a3", "w", "b"], ["c"], strides=[320], kernel_shape=[320]),
    h.make_node("Transpose", ["c"], ["feats"], perm=[0, 2, 1]),
], "vec", [h.make_tensor_value_info("audio", TP.FLOAT, [1, "N"])],
   [h.make_tensor_value_info("feats", TP.FLOAT, [1, "T", "C"])],
   [C("ax1", np.array([1], np.int64)), C("w", rng.standard_normal((16, 1, 320)).astype(np.float32) * 0.01),
    C("b", np.zeros(16, np.float32))]), "contentvec.onnx")

# swift: audio[1,N], fmin, fmax -> pitch[1,n]=200Hz, confidence[1,n]=0.9, n = N // 256
save(h.make_graph([
    h.make_node("Unsqueeze", ["audio", "ax1"], ["a3"]),
    h.make_node("Conv", ["a3", "w0", "b200"], ["p3"], strides=[256], kernel_shape=[256]),
    h.make_node("Conv", ["a3", "w0", "b09"], ["c3"], strides=[256], kernel_shape=[256]),
    h.make_node("Squeeze", ["p3", "ax1"], ["pitch"]),
    h.make_node("Squeeze", ["c3", "ax1"], ["confidence"]),
], "swift", [h.make_tensor_value_info("audio", TP.FLOAT, [1, "N"]),
             h.make_tensor_value_info("fmin", TP.FLOAT, []), h.make_tensor_value_info("fmax", TP.FLOAT, [])],
   [h.make_tensor_value_info("pitch", TP.FLOAT, [1, "n"]), h.make_tensor_value_info("confidence", TP.FLOAT, [1, "n"])],
   [C("ax1", np.array([1], np.int64)), C("w0", np.zeros((1, 1, 256), np.float32)),
    C("b200", np.array([200.0], np.float32)), C("b09", np.array([0.9], np.float32))]), "swift.onnx")

# voice: Applio voice.onnx 와 같은 입력. head = floor(T*(1-rate)), audio = nsff0[head:]/1000 를 400배 늘림 (40kHz)
save(h.make_graph([
    h.make_node("Shape", ["phone"], ["shp"]),
    h.make_node("Gather", ["shp", "i1"], ["t"]),
    h.make_node("Cast", ["t"], ["tf"], to=TP.FLOAT),
    h.make_node("Sub", ["one", "rate"], ["omr"]),
    h.make_node("Mul", ["tf", "omr"], ["hf"]),
    h.make_node("Floor", ["hf"], ["hfl"]),
    h.make_node("Cast", ["hfl"], ["head"], to=TP.INT64),
    h.make_node("Slice", ["nsff0", "head", "big", "ax1"], ["f"]),
    h.make_node("Div", ["f", "k1000"], ["fs"]),
    h.make_node("Unsqueeze", ["fs", "ax2"], ["f3"]),
    h.make_node("Tile", ["f3", "rep"], ["ft"]),
    h.make_node("Reshape", ["ft", "outshape"], ["audio"]),
], "voice", [
    h.make_tensor_value_info("phone", TP.FLOAT, [1, "T", "C"]),
    h.make_tensor_value_info("phone_lengths", TP.INT64, [1]),
    h.make_tensor_value_info("sid", TP.INT64, [1]),
    h.make_tensor_value_info("rate", TP.FLOAT, [1]),
    h.make_tensor_value_info("pitch", TP.INT64, [1, "T"]),
    h.make_tensor_value_info("nsff0", TP.FLOAT, [1, "T"]),
], [h.make_tensor_value_info("audio", TP.FLOAT, [1, 1, "S"])], [
    C("i1", np.array([1], np.int64)), C("one", np.array([1.0], np.float32)),
    C("big", np.array([1 << 30], np.int64)), C("ax1", np.array([1], np.int64)), C("ax2", np.array([2], np.int64)),
    C("k1000", np.array(1000.0, np.float32)), C("rep", np.array([1, 1, 400], np.int64)),
    C("outshape", np.array([1, 1, -1], np.int64)),
]), "voice.onnx")
print("ok", sorted(p.name for p in out.iterdir()))
