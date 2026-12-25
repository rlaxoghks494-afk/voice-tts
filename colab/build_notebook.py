"""colab/train_my_voice.ipynb 를 만듭니다. (python colab/build_notebook.py)

노트북 안에 export_mobile.py, rvc_onnx.py 내용을 그대로 넣어서,
비공개 저장소를 클론하지 않아도 Colab에서 바로 돌아가게 합니다.
"""

import json
from pathlib import Path

HERE = Path(__file__).parent
APPLIO_COMMIT = "a8e5ad4"  # 2026-12-15 Applio main. 검증한 버전으로 고정


def md(text):
    return {"cell_type": "markdown", "metadata": {}, "source": text.strip("\n")}


def code(text, title=None):
    return {"cell_type": "code", "metadata": {"cellView": "form"} if title else {},
            "execution_count": None, "outputs": [], "source": text.strip("\n")}


def writefile(name):
    return code(f"%%writefile /content/{name}\n" + (HERE / name).read_text("utf-8"))


cells = [
    md("""
# 🎙 내 목소리 모델 만들기 (폰 앱용)

이 노트북은 **딱 한 번** 실행하면 됩니다. 끝나면 구글 드라이브의 `voice-tts/model` 폴더에
폰 앱에서 쓸 파일(`voice.onnx`, `contentvec.onnx`, `index.onnx`, `swift.onnx`, `voice.json`)이 생깁니다. 앱에는 voice, contentvec, index 세 개만 넣으면 됩니다.

**시작 전에**
1. 위 메뉴 **런타임 → 런타임 유형 변경 → T4 GPU** 를 고르세요.
2. 구글 드라이브 `voice-tts/dataset` 폴더에 내 목소리 녹음을 넣거나, 1번 칸에서 폰 파일을 바로 고르세요.
   - 조용한 곳에서 평소처럼 말한 녹음, **합쳐서 10~30분**이면 가장 좋습니다 (최소 2분, 5분부터 확 좋아짐).
   - 음악·다른 사람 목소리·잡음이 없을수록 좋습니다. 폰 녹음(m4a 등) 그대로 넣어도 됩니다.
   - **통화할 때처럼 말한 녹음이 제일 좋습니다.** 책 읽듯 또박또박만 하면 통화 말투가 어색해져요.
     "어~", "음…", "아 진짜?", 웃음, 질문, 짧은 대답처럼 평소 말버릇을 섞어 주세요.
   - 작게·크게, 높게·낮게, 빠르게·느리게 말한 부분이 골고루 있으면 발음이 덜 뭉개집니다.
   - ㅅ·ㅆ·ㅊ·ㅍ 같은 소리가 많은 문장도 넣어 주세요 (예: "쓸쓸한 사람이 시원한 수박을 샀어요", "오빠 빨리 와 봐").
   - 마이크는 입에서 한 뼘 정도. 너무 가까우면 바람 소리, 너무 멀면 방 울림이 같이 학습됩니다.
   - 블루투스 이어폰 마이크 말고 **폰 마이크**로 녹음하세요 (이어폰 마이크는 음질이 낮아 발음이 뭉개져요).
3. 아래 칸을 위에서부터 차례로 ▶ 눌러 실행하세요. (폰 브라우저에서도 됩니다)
"""),
    code("""
# @title 1. 구글 드라이브 연결 + 녹음 준비
# @markdown 드라이브 `voice-tts/dataset` 폴더(하위 폴더 포함)의 녹음을 씁니다. 비어 있으면 폰에서 파일을 바로 고를 수 있어요.
from google.colab import drive, files as colab_files
from pathlib import Path
import subprocess, shutil
drive.mount("/content/drive")
ROOT = Path("/content/drive/MyDrive/voice-tts")
DATASET = ROOT / "dataset"
MODEL_OUT = ROOT / "model"
DATASET.mkdir(parents=True, exist_ok=True)
AUDIO_EXT = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac", ".3gp", ".amr", ".opus", ".webm", ".mp4"}
find = lambda: sorted(p for p in DATASET.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXT)
if not find():
    print("드라이브 voice-tts/dataset 폴더가 비어 있어요. 아래 [파일 선택]으로 녹음을 골라 주세요 (여러 개 가능).")
    for name, data in colab_files.upload().items():
        (DATASET / Path(name).name).write_bytes(data)
src_files = find()
if not src_files:
    raise SystemExit("녹음 파일이 없어요. 드라이브 voice-tts/dataset 에 넣거나 파일을 골라 주세요.")
# 어떤 형식이든 학습 도구가 읽을 수 있는 wav로 바꿉니다
WAV_DIR = Path("/content/dataset_wav")
shutil.rmtree(WAV_DIR, ignore_errors=True); WAV_DIR.mkdir()
total = 0.0
for i, p in enumerate(src_files):
    out = WAV_DIR / f"{i:03d}.wav"
    r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(p), "-ac", "1", "-ar", "44100", str(out)])
    if r.returncode == 0:
        sec = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(out)], capture_output=True, text=True).stdout or 0)
        total += sec
        print(f"  ✓ {p.name} ({sec:.0f}초)")
    else:
        print(f"  ✗ {p.name} (읽을 수 없어 건너뜀)")
files = sorted(WAV_DIR.glob("*.wav"))
print(f"\\n녹음 {len(files)}개, 합계 {total/60:.1f}분")
if total < 60:
    print("⚠️ 1분보다 짧아요. 2분 이상(가능하면 5~10분) 넣으면 훨씬 비슷해져요.")
""", title=True),
    writefile("export_mobile.py"),
    writefile("rvc_onnx.py"),
    writefile("diagnose.py"),
    code(f"""
# @title 2. 학습 도구 설치 (5~10분)
import subprocess, os
from pathlib import Path
os.chdir("/content")
if not Path("/content/Applio").exists():
    !git clone -q https://github.com/IAHispano/Applio
%cd /content/Applio
!git -c advice.detachedHead=false checkout -q {APPLIO_COMMIT}
!curl -LsSf https://astral.sh/uv/install.sh | sh
# 이미 설치된 Colab에서 다시 실행하면 uv가 "덮어쓸까요?"를 묻고 멈춥니다. 그래서 있으면 건너뜁니다
if not Path("/content/Applio/.venv/bin/python").exists():
    !uv venv .venv --python 3.12 --seed -q
!uv pip install -q -r requirements.txt onnxslim --extra-index-url https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match --python /content/Applio/.venv/bin/python
!/content/Applio/.venv/bin/python core.py prerequisites --models --pretraineds-hifigan --exe
!cp -n assets/config_template.json assets/config.json
PY = "/content/Applio/.venv/bin/python"
# Colab은 그래프 출력 방식을 노트북 전용으로 정해 두는데, 학습 도구는 그걸 못 읽어서 일반 방식으로 바꿉니다
os.environ["MPLBACKEND"] = "Agg"
print("✓ 설치 완료")
""", title=True),
    code("""
# @title 3. 내 목소리 학습 (30분~1시간 30분)
# @markdown 녹음이 5분 이상이면 300, 2분 정도면 500을 권장합니다.
# @markdown 학습 상태는 25 에포크마다 드라이브 `voice-tts/train_backup`에 저장돼요. Colab을 닫았다가 다시 와도 위에서부터 차례로 3번까지 실행하면 이어서 학습합니다. 학습 전에 G·D 파일을 직접 열어 보고, 못 열면 처음부터 학습하지 않고 멈춰요.
model_name = "my_voice2"  # @param {type:"string"}
total_epoch = 300  # @param {type:"integer"}
# @markdown D 파일만 깨져서 멈췄을 때만 켜세요: G 회차부터 이어 가고 D는 기본 모델에서 새로 시작합니다.
d_fresh_if_broken = False  # @param {type:"boolean"}
sample_rate = "40000"
CHECK_SRC = __CHECK_SRC__
import shlex, multiprocessing, os, threading, time
os.environ["MPLBACKEND"] = "Agg"
if not files:
    raise SystemExit("먼저 1번 칸에서 녹음을 준비해 주세요.")
cores = str(multiprocessing.cpu_count())
LOG_DIR = Path("/content/Applio/logs") / model_name
BACKUP = ROOT / "train_backup" / model_name
LOG_DIR.mkdir(parents=True, exist_ok=True)
BACKUP.mkdir(parents=True, exist_ok=True)
backup_glob = ("G_*.pth", "D_*.pth", f"{model_name}_*e_*s.pth")

def _newest(d, pat):
    c = sorted(d.glob(pat), key=lambda p: p.stat().st_mtime)
    return c[-1] if c else None

# 드라이브에 저장된 학습 상태가 있으면 직접 열어 보고 가져와서 이어서 학습합니다.
# (학습 도구는 G·D를 못 읽으면 오류 없이 1회부터 다시 시작해서, 먼저 확인하고 못 열면 멈춥니다)
import subprocess
Path("/content/checkpoint_check.py").write_text(CHECK_SRC, "utf-8")  # 확인 도구를 이 칸에서 직접 만듭니다
_chk = subprocess.run([PY, "/content/checkpoint_check.py", str(BACKUP), str(LOG_DIR), model_name, str(total_epoch)] + (["fresh-d"] if d_fresh_if_broken else []), capture_output=True, text=True)
print(_chk.stdout + _chk.stderr)  # Colab은 다른 프로그램 출력을 그냥은 안 보여 줘서 직접 출력
if _chk.returncode != 0:
    raise SystemExit(f"멈춤 (코드 {_chk.returncode}). 이 칸 출력을 위로 올려 「드라이브의 학습 상태 확인」 아래 줄을 확인해 주세요. 드라이브의 학습 파일은 그대로 두었어요.")
RESUME_EPOCH = int((LOG_DIR / ".resume_epoch").read_text() or 0)
# D만 새로 시작할 때: 학습 도구는 D를 못 읽으면 G까지 버리고 처음부터 시작해서, D 읽기만 따로 감쌉니다
_train_py = Path("/content/Applio/rvc/train/train.py")
_t = _train_py.read_text()
_orig_d = '''        _, _, _, epoch_str, scaler_dict = load_checkpoint(
            latest_checkpoint_path(experiment_dir, "D_*.pth"), net_d, optim_d
        )
'''
_fresh_d = '''        try:
            _, _, _, epoch_str, scaler_dict = load_checkpoint(
                latest_checkpoint_path(experiment_dir, "D_*.pth"), net_d, optim_d
            )
        except Exception as _e:
            print(f"D 없이 이어서 학습: 기본 D 사용 ({_e})", flush=True)
            _ck = torch.load(pretrainD, map_location="cpu", weights_only=True)["model"]
            (net_d.module if hasattr(net_d, "module") else net_d).load_state_dict(_ck)
            for _g in optim_d.param_groups:
                _g.setdefault("initial_lr", _g["lr"])
'''
if (LOG_DIR / ".fresh_d").exists():
    if _orig_d in _t:
        _train_py.write_text(_t.replace(_orig_d, _fresh_d))
    elif _fresh_d not in _t:
        raise SystemExit("학습 도구 코드가 예상과 달라 D만 새로 시작하기를 적용하지 못했어요.")
elif _fresh_d in _t:
    _train_py.write_text(_t.replace(_fresh_d, _orig_d))

def _iteration(p):
    import torch
    try:
        return torch.load(str(p), map_location="cpu", weights_only=True)["iteration"]
    except Exception:
        return -1

# 학습하는 동안 새로 저장된 상태를 드라이브로 복사
def _sync():
    for pat in backup_glob:
        src = _newest(LOG_DIR, pat)
        if not src:
            continue
        dst = BACKUP / src.name
        if dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            continue
        if time.time() - src.stat().st_mtime < 20:  # 아직 쓰는 중
            continue
        # 이어서 시작한 회차보다 낮은 G·D(처음부터 다시 시작한 것)는 드라이브에 덮어쓰지 않습니다.
        # 예전 학습 파일은 지우지 않습니다.
        if pat != backup_glob[2] and _iteration(src) <= RESUME_EPOCH:
            continue
        shutil.copy2(src, BACKUP / (src.name + ".tmp"))
        os.replace(BACKUP / (src.name + ".tmp"), dst)
        print(f"\\n[드라이브에 저장] {src.name}", flush=True)

_stop = threading.Event()
def _loop():
    while not _stop.wait(60):
        try:
            _sync()
        except Exception as e:
            print("[백업 실패]", e, flush=True)
if "_backup_stop" in globals():
    _backup_stop.set()
_backup_stop = _stop
threading.Thread(target=_loop, daemon=True).start()
%cd /content/Applio
!{PY} core.py preprocess --model-name {shlex.quote(model_name)} --dataset-path {shlex.quote(str(WAV_DIR))} --sample-rate {sample_rate} --cpu-cores {cores} --cut-preprocess Automatic
!{PY} core.py extract --model-name {shlex.quote(model_name)} --f0-method rmvpe --sample-rate {sample_rate} --cpu-cores {cores} --gpu 0 --embedder-model contentvec
!{PY} core.py train --model-name {shlex.quote(model_name)} --save-every-epoch 25 --save-only-latest --total-epoch {total_epoch} --sample-rate {sample_rate} --batch-size 8 --gpu 0 --vocoder HiFi-GAN
""", title=True),
    code("""
# @title 4. 폰용 파일 만들기 → 드라이브 voice-tts/model (Colab을 새로 열었다면 1, 2번 다음 바로 이 칸)
import glob
try:
    _sync()  # 마지막 학습 상태도 드라이브에 저장
except NameError:
    pass
import shlex
if "ROOT" not in globals():
    raise SystemExit("먼저 1번 칸(구글 드라이브 연결)부터 실행해 주세요. Colab을 새로 열면 1 → 2번을 다시 해야 해요.")
if "model_name" not in globals():  # 3번을 안 돌렸으면 드라이브에서 가장 최근에 학습한 모델을 씁니다
    _dirs = sorted((d for d in (ROOT / "train_backup").glob("*") if d.is_dir()), key=os.path.getmtime)
    model_name = _dirs[-1].name if _dirs else "my_voice"
print("모델 이름:", model_name)
PY = "/content/Applio/.venv/bin/python"
weights = sorted(glob.glob(f"/content/Applio/logs/{model_name}/{model_name}_*e_*s.pth"), key=os.path.getmtime)
if not weights:  # Colab을 새로 열었으면 드라이브에 저장해 둔 학습 결과를 씁니다
    weights = sorted(glob.glob(str(ROOT / "train_backup" / model_name / f"{model_name}_*e_*s.pth")), key=os.path.getmtime)
if not weights:
    raise SystemExit("학습된 모델을 찾지 못했습니다. 3번 칸이 끝까지 돌았는지 확인하세요.")
print("사용할 모델:", weights[-1])
%cd /content/Applio
_ext = f"/content/Applio/logs/{model_name}/extracted"
# 1) 목소리·말 분석 파일 먼저 (인덱스 만들다 멈춰도 이건 남도록)
!{PY} -u /content/export_mobile.py --pth {shlex.quote(weights[-1])} --out {shlex.quote(str(MODEL_OUT))} --no-index
# 2) 닮은 정도를 높이는 index.onnx (따로 실행)
!{PY} -u /content/export_mobile.py --pth {shlex.quote(weights[-1])} --out {shlex.quote(str(MODEL_OUT))} --extracted {shlex.quote(_ext)} --wav-dir {shlex.quote(str(WAV_DIR))} --only-index
print("\\n끝! 드라이브 voice-tts/model 의 voice.onnx, contentvec.onnx, index.onnx 를 앱에서 불러오세요.")
""", title=True),
    code("""
# @title 4-1. (4번이 index.onnx를 만들다 멈췄을 때) index.onnx만 다시 만들기 — 1, 2번 다음 이 칸
import glob, shlex
if "ROOT" not in globals():
    raise SystemExit("먼저 1번 칸(구글 드라이브 연결)부터 실행해 주세요.")
if "model_name" not in globals():
    _dirs = sorted((d for d in (ROOT / "train_backup").glob("*") if d.is_dir()), key=os.path.getmtime)
    model_name = _dirs[-1].name if _dirs else "my_voice"
print("모델 이름:", model_name)
PY = "/content/Applio/.venv/bin/python"
weights = sorted(glob.glob(str(ROOT / "train_backup" / model_name / f"{model_name}_*e_*s.pth")), key=os.path.getmtime)
if not weights:
    raise SystemExit("학습 결과를 찾지 못했어요.")
%cd /content/Applio
!{PY} -u /content/export_mobile.py --pth {shlex.quote(weights[-1])} --out {shlex.quote(str(MODEL_OUT))} --extracted /nonexistent --wav-dir {shlex.quote(str(WAV_DIR))} --only-index
""", title=True),
    code("""
# @title 5. 폰과 같은 방식으로 미리 들어보기
# @markdown 아무 녹음이나 하나 골라 내 목소리로 바꿔 봅니다. 여기서 잘 들리면 폰에서도 똑같이 나옵니다.
semitones = 0  # @param {type:"slider", min:-12, max:12, step:1}
import subprocess
from IPython.display import Audio, display
test_src = str(files[0])
code_ = f'''
import sys, numpy as np, librosa, soundfile as sf
sys.path.insert(0, "/content")
from rvc_onnx import OnnxVoice
v = OnnxVoice({str(MODEL_OUT)!r})
wav, _ = librosa.load({test_src!r}, sr=16000, mono=True, duration=15)
out = v.convert(wav, semitones={semitones})
sf.write("/content/preview.wav", out, v.sr)
print("✓", len(out) / v.sr, "초")
'''
subprocess.run([PY, "-c", code_], check=True)
display(Audio("/content/preview.wav"))
""", title=True),
    code("""
# @title 6. (소리가 이상할 때) 원인 찾기 — Colab을 새로 열었다면 1, 2번 다음 바로 이 칸
# @markdown 같은 녹음을 4가지 방식으로 바꿔 들려줍니다. 어느 것이 깨끗하고 어느 것부터 지지직거리는지 알려 주세요. (3~5분)
import glob, subprocess
from IPython.display import Audio, display
if "ROOT" not in globals():
    raise SystemExit("먼저 1번 칸(구글 드라이브 연결)부터 실행해 주세요. Colab을 새로 열면 1 → 2번을 다시 해야 해요.")
if "model_name" not in globals():  # 3번을 안 돌렸으면 드라이브에서 가장 최근에 학습한 모델을 씁니다
    _dirs = sorted((d for d in (ROOT / "train_backup").glob("*") if d.is_dir()), key=os.path.getmtime)
    model_name = _dirs[-1].name if _dirs else "my_voice"
print("모델 이름:", model_name)
weights = sorted(glob.glob(f"/content/Applio/logs/{model_name}/{model_name}_*e_*s.pth"), key=os.path.getmtime)
if not weights:  # Colab을 새로 열었으면 드라이브에 저장해 둔 학습 결과를 씁니다
    weights = sorted(glob.glob(str(ROOT / "train_backup" / model_name / f"{model_name}_*e_*s.pth")), key=os.path.getmtime)
if not weights:
    raise SystemExit("학습 결과를 찾지 못했어요. 드라이브 voice-tts/train_backup 폴더를 확인해 주세요.")
print("사용할 학습 결과:", weights[-1])
PY = "/content/Applio/.venv/bin/python"
%cd /content/Applio
# 진행 상황이 화면에 바로 보이도록 ! 로 실행합니다
_src, _pth = str(files[0]), weights[-1]
!{PY} -u /content/diagnose.py --src "{_src}" --pth "{_pth}" --model "{MODEL_OUT}" --out /content/diag --semitones 0
for name, label in [("0_original", "원래 녹음"), ("A_applio", "A: 학습 도구 원래 방식"),
                    ("B_onnx_fp32vec_rmvpe", "B: 폰용 목소리 모델"),
                    ("C_onnx_int8vec_rmvpe", "C: + 폰용 말 분석"),
                    ("D_phone", "D: 폰과 똑같은 방식 (인덱스 없이)"),
                    ("E_phone_index", "E: 폰 + 인덱스 50% (새 앱과 같은 방식)")]:
    if os.path.exists(f"/content/diag/{name}.wav"):
        print(label)
        display(Audio(f"/content/diag/{name}.wav"))
""", title=True),
    md("""
## 다 됐어요 🎉
1. 폰에서 **구글 드라이브 앱 → voice-tts/model** 폴더의 **voice.onnx, contentvec.onnx, index.onnx** 를 다운로드하세요.
2. 앱의 **"모델 파일 불러오기"** 로 세 파일을 고르고 **"모델 열기"** 를 누르면 끝입니다.
"""),
]

nb = {
    "cells": cells,
    "metadata": {
        "accelerator": "GPU",
        "colab": {"provenance": [], "gpuType": "T4"},
        "kernelspec": {"display_name": "Python 3", "name": "python3"},
        "language_info": {"name": "python"},
    },
    "nbformat": 4,
    "nbformat_minor": 0,
}
for c in cells:
    if c["cell_type"] == "code" and "__CHECK_SRC__" in c["source"]:
        c["source"] = c["source"].replace("__CHECK_SRC__", repr((HERE / "checkpoint_check.py").read_text("utf-8")))
(HERE / "train_my_voice.ipynb").write_text(json.dumps(nb, ensure_ascii=False, indent=1) + "\n", "utf-8")
print("wrote", HERE / "train_my_voice.ipynb")
