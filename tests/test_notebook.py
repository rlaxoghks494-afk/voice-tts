import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_notebook_is_up_to_date(tmp_path):
    """colab/*.py 를 고치고 build_notebook.py 를 다시 안 돌렸으면 실패합니다."""
    nb = ROOT / "colab" / "train_my_voice.ipynb"
    before = nb.read_text("utf-8")
    subprocess.run([sys.executable, str(ROOT / "colab" / "build_notebook.py")], check=True, capture_output=True)
    assert nb.read_text("utf-8") == before, "python colab/build_notebook.py 를 실행해 노트북을 갱신하세요"


def test_notebook_embeds_scripts():
    nb = json.loads((ROOT / "colab" / "train_my_voice.ipynb").read_text("utf-8"))
    sources = ["".join(c["source"]) if isinstance(c["source"], list) else c["source"] for c in nb["cells"]]
    for name in ("voice_train.py", "export_mobile.py", "rvc_onnx.py"):
        body = (ROOT / "colab" / name).read_text("utf-8")
        assert any(s == f"%%writefile /content/{name}\n" + body.strip("\n") for s in sources)


def test_code_cells_compile():
    """칸마다 파이썬 문법이 맞는지 (글자 속 줄바꿈 실수 등)"""
    nb = json.loads((ROOT / "colab" / "train_my_voice.ipynb").read_text("utf-8"))
    for i, c in enumerate(nb["cells"]):
        if c["cell_type"] == "code" and not c["source"].startswith("%%writefile"):
            compile(c["source"], f"cell{i}", "exec")
