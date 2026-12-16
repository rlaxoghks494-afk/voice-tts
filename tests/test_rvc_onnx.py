import numpy as np

from colab.rvc_onnx import align_f0, f0_to_coarse, repeat_frames


def test_f0_to_coarse_range():
    f0 = np.array([0.0, 50.0, 220.0, 1100.0, 3000.0])
    c = f0_to_coarse(f0)
    assert c.dtype == np.int64
    assert c[0] == 1 and c[1] == 1 and c[3] == 255 and c[4] == 255
    assert 1 < c[2] < 255


def test_align_f0_interpolates_and_masks():
    pitch = np.full(100, 200.0)
    conf = np.ones(100)
    conf[50:] = 0.0  # 뒤쪽 절반은 무성음
    out = align_f0(pitch, conf, 160)
    assert out.shape == (160,)
    assert np.allclose(out[:70], 200.0, rtol=1e-4)
    assert (out[90:] == 0).all()


def test_align_f0_all_unvoiced():
    assert not align_f0(np.zeros(10), np.zeros(10), 20).any()


def test_repeat_frames():
    x = np.arange(6, dtype=np.float32).reshape(1, 3, 2)
    y = repeat_frames(x)
    assert y.shape == (1, 6, 2) and (y[0, 0] == y[0, 1]).all()


def test_repair_subharmonics_fixes_octave_drop():
    from colab.rvc_onnx import repair_subharmonics
    p = np.full(40, 200.0); c = np.full(40, 0.9); p[10:16] = 100.0; c[10:16] = 0.6
    rp, rc = repair_subharmonics(p, c)
    assert np.allclose(rp[10:16], 200.0) and (rc[10:16] >= 0.5).all()
    assert np.allclose(rp[:10], 200.0)


def test_index_onnx_matches_applio_formula(tmp_path):
    import onnxruntime as ort
    from onnx import load, numpy_helper
    from colab.export_mobile import export_index
    rng = np.random.default_rng(1)
    p = export_index(tmp_path, rng.normal(size=(300, 32)).astype(np.float32))
    x = rng.normal(size=(1, 20, 32)).astype(np.float32)
    y = ort.InferenceSession(str(p)).run(None, {"feats": x, "rate": np.array([0.75], np.float32)})[0]
    cs = [numpy_helper.to_array(t) for t in load(str(p)).graph.initializer if numpy_helper.to_array(t).ndim == 2][0]
    d = ((x[0][:, None] - cs[None]) ** 2).sum(-1)
    ix = np.argsort(d, 1)[:, :8]
    w = (1 / np.take_along_axis(d, ix, 1)) ** 2
    w /= w.sum(1, keepdims=True)
    ref = (cs[ix] * w[..., None]).sum(1) * 0.75 + x[0] * 0.25
    assert np.abs(y[0] - ref).max() < 1e-4
