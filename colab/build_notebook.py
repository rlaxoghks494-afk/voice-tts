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
# 🎙 내 목소리 모델 만들기 (폰 앱용, 무료)

내 녹음으로 학습해서 앱에 넣을 파일 **voice.onnx, contentvec.onnx, index.onnx** 를 만듭니다. m4a 그대로 올리면 됩니다.
**캐글**과 **콜랩** 둘 다에서 됩니다. 캐글은 폰을 꺼도 계속 돌아서 더 편합니다.

**캐글에서 하기**
1. [kaggle.com/datasets/new](https://www.kaggle.com/datasets/new) 에서 녹음을 올립니다. 비공개(Private) 그대로 두세요. 그다음 이 노트북에서 **Add Input** 을 눌러 방금 올린 것을 넣습니다.
2. 설정에서 **Accelerator: GPU T4 x2**, **Internet: On** 을 확인합니다.
3. **Save Version → Save & Run All (Commit)** 을 누릅니다. 이제 폰을 꺼도 됩니다.
4. 끝나면 이 노트북의 **Output** 에서 `phone_files` 안의 파일을 받습니다.

**콜랩에서 하기**
1. 구글 드라이브 `voice-tts/dataset` 폴더에 녹음을 넣습니다. 드라이브 빈 공간이 5GB쯤 필요합니다.
2. **런타임 → 런타임 유형 변경 → T4 GPU**, 그다음 **런타임 → 모두 실행** 을 누르고 화면을 켜 둡니다.
3. 끝나면 드라이브 `voice-tts/model/모델이름` 에 파일이 생깁니다.

**중간에 멈췄을 때**
- **콜랩:** 다시 **모두 실행** 만 누르면 마지막 저장(약 10분 간격)부터 이어집니다.
- **캐글:** 12시간 제한이 오기 전에 스스로 저장하고 끝냅니다. 다 못 끝냈으면 그 실행의 **Output** 을 **Add Input** 으로 넣고
  다시 **Save & Run All** 을 누르면 이어집니다. 실행을 직접 취소하면 그 실행에서 학습한 것은 남지 않을 수 있습니다.

**좋은 녹음:** 합쳐서 10~30분, 조용한 곳, 폰 마이크, 음악이나 다른 사람 목소리 없이, 통화할 때처럼 자연스럽게.
"""),
    code("""
# @title 1. 설정과 녹음 준비
# @markdown 이름이 같으면 이어서 학습하고, 이름을 바꾸면 새로 학습합니다.
model_name = "my_voice3"  # @param {type:"string"}
# @markdown 0이면 녹음 길이에 맞춰 정합니다 (5분 미만 500, 20분 이하 400, 그보다 길면 300). 더 학습하려면 끝난 회차보다 큰 숫자를 넣으세요.
total_epoch = 0  # @param {type:"integer"}
import os, shutil, subprocess, sys, time
from pathlib import Path
T0 = time.time()
KAGGLE = Path("/kaggle/working").is_dir()
os.makedirs("/content", exist_ok=True)
os.chdir("/content")
os.environ.pop("PYTHONPATH", None)
os.environ["MPLBACKEND"] = "Agg"  # 노트북 전용 그래프 방식을 학습 도구가 못 읽어서 일반 방식으로 바꿉니다
AUDIO_EXT = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac", ".3gp", ".amr", ".opus", ".webm", ".mp4"}
OURS = {"voice-tts", "phone_files", "train_backup"}  # 지난 실행이 만든 폴더 (녹음으로 쓰지 않음)
if subprocess.run("nvidia-smi", shell=True, capture_output=True).returncode:
    raise RuntimeError("GPU가 꺼져 있어요. " + ("설정에서 Accelerator를 GPU T4 x2로" if KAGGLE else "런타임 → 런타임 유형 변경에서 T4 GPU로") + " 바꾼 뒤 다시 실행해 주세요.")
if KAGGLE:
    ROOT, MODEL_OUT, DATASET = Path("/kaggle/working/voice-tts"), Path("/kaggle/working/phone_files"), Path("/kaggle/input")
    PREVIOUS = [d for d in DATASET.rglob(model_name) if d.is_dir() and d.parent.name == "train_backup"]
    STOP_AT = T0 + 10.5 * 3600  # 12시간 제한 전에 저장하고, 남은 시간에 폰용 파일을 만듭니다
else:
    from google.colab import drive
    drive.mount("/content/drive")
    ROOT = Path("/content/drive/MyDrive/voice-tts")
    MODEL_OUT, DATASET = ROOT / "model" / model_name, ROOT / "dataset"
    DATASET.mkdir(parents=True, exist_ok=True)
    PREVIOUS, STOP_AT = [], 0
find = lambda: sorted(p for p in DATASET.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXT
                      and not OURS & set(p.relative_to(DATASET).parts))
if not find() and not KAGGLE:
    from google.colab import files as colab_files
    print("드라이브 voice-tts/dataset 폴더가 비어 있어요. 아래 [파일 선택]으로 녹음을 골라 주세요 (여러 개 가능).")
    for name, data in colab_files.upload().items():
        (DATASET / Path(name).name).write_bytes(data)
if not find():
    raise RuntimeError("녹음 파일이 없어요. " + ("Add Input 으로 녹음을 올려 주세요." if KAGGLE else "드라이브 voice-tts/dataset 에 넣어 주세요."))
if not shutil.which("ffmpeg"):
    subprocess.run("apt-get -qq update && apt-get -qq install -y ffmpeg", shell=True, check=True)
# 어떤 형식이든 학습 도구가 읽는 wav로 풉니다. 소리를 깎지 않게 원래 샘플레이트 그대로, 필터나 잡음 제거 없이
WAV_DIR = Path("/content/dataset_wav")
shutil.rmtree(WAV_DIR, ignore_errors=True); WAV_DIR.mkdir()
total, bad = 0.0, []
for i, p in enumerate(find()):
    out = WAV_DIR / f"{i:03d}.wav"
    r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(p), "-vn", "-ac", "1", "-c:a", "pcm_f32le",
                        "-map_metadata", "-1", "-fflags", "+bitexact", str(out)])
    if r.returncode:
        out.unlink(missing_ok=True)
        bad.append(p.name)
        continue
    rate, sec = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=sample_rate:format=duration", "-of", "default=nw=1:nk=1", str(out)],
                               capture_output=True, text=True).stdout.split()
    total += float(sec)
    low = "  ⚠️ 음질이 낮은 녹음이에요 (통화 녹음이나 블루투스 마이크?)" if int(rate) < 32000 else ""
    print(f"  ✓ {p.name} ({float(sec):.0f}초, {int(rate) / 1000:g}kHz){low}")
for name in bad:
    print(f"  ✗ {name} (읽을 수 없어 건너뜀)")
if not total:
    raise RuntimeError("읽을 수 있는 녹음이 없어요.")
TOTAL = total_epoch or (500 if total < 300 else 400 if total <= 1200 else 300)
print(f"\\n녹음 합계 {total / 60:.1f}분, 모델 이름 {model_name}, 목표 {TOTAL}회")
if total < 120:
    print("⚠️ 2분보다 짧아요. 10분 이상이면 훨씬 비슷해져요.")

def run(*cmd):
    '학습 도구를 돌리고 진행 막대만 빼고 화면에 보여 줍니다. 끝 코드를 돌려줍니다.'
    p = subprocess.Popen([str(c) for c in cmd], cwd="/content/Applio", stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    for line in p.stdout:
        if line.strip() and "it/s]" not in line and "s/it]" not in line:
            print(line.strip(), flush=True)
    return p.wait()
""", title=True),
    writefile("voice_train.py"),
    writefile("export_mobile.py"),
    writefile("rvc_onnx.py"),
    writefile("diagnose.py"),
    code("""
# @title 2. 학습 도구 설치 (5~10분)
PY = "/content/Applio/.venv/bin/python"
def sh(cmd):
    if subprocess.run(cmd, shell=True, cwd="/content/Applio" if Path("/content/Applio").exists() else "/content").returncode:
        raise RuntimeError("설치하다 멈췄어요. 인터넷이 켜져 있는지 확인하고 다시 실행해 주세요.")
if not Path("/content/Applio/.git").exists():
    sh("git clone -q https://github.com/IAHispano/Applio /content/Applio")
sh("git -c advice.detachedHead=false checkout -q APPLIO_COMMIT")
sh(f"{sys.executable} -m pip install -q uv")
if not Path(PY).exists():
    sh(f"{sys.executable} -m uv venv .venv --python 3.12 --seed -q")
sh(f"{sys.executable} -m uv pip install -q -r requirements.txt onnxslim --extra-index-url https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match --python {PY}")
sh(f"{PY} core.py prerequisites --models --pretraineds-hifigan --exe")
print("✓ 설치 완료")
""".replace("APPLIO_COMMIT", APPLIO_COMMIT), title=True),
    code("""
# @title 3. 학습 (멈춰도 다시 실행하면 이어집니다)
# @markdown 약 10분마다 저장합니다. 예전 노트북에서 만든 D 파일만 깨져서 멈췄을 때만 아래를 켜세요.
d_fresh_if_broken = False  # @param {type:"boolean"}
failed = run(PY, "-u", "/content/voice_train.py", "train", "--model", model_name, "--total", TOTAL, "--store", ROOT, "--work", "/content/work",
             "--wavs", WAV_DIR, "--stop-at", STOP_AT, *(["--fresh-d"] if d_fresh_if_broken else []), "--previous", *PREVIOUS)
if failed:
    # 캐글은 여기서 오류로 끝내지 않고, 저장된 데까지라도 폰용 파일을 만들게 합니다
    if KAGGLE and any((ROOT / "train_backup" / model_name).glob(f"{model_name}_*e_*s.pth")):
        print("학습이 다 끝나지는 않았어요. 저장된 데까지로 계속합니다.")
    else:
        raise RuntimeError("멈췄어요. 바로 위 [멈춤] 줄을 확인해 주세요. 저장된 학습은 그대로 있어요.")
""", title=True),
    code("""
# @title 4. 가장 닮은 회차 골라 폰용 파일 만들기
# @markdown 0이면 자동으로 고릅니다. 들어 보고 다른 회차가 더 좋으면 그 숫자를 넣고 이 칸만 다시 실행하세요.
use_epoch = 0  # @param {type:"integer"}
from IPython.display import Audio, display
if run(PY, "-u", "/content/voice_train.py", "compare", "--model", model_name, "--store", ROOT, "--work", "/content/work", "--epoch", use_epoch):
    raise RuntimeError("회차를 고르지 못했어요. 바로 위 [멈춤] 줄을 확인해 주세요.")
best = Path("/content/work/compare/best.txt").read_text("utf-8")
for w in sorted(Path("/content/work/compare").glob("*.wav")):
    print(w.stem)
    display(Audio(str(w)))
export = [PY, "-u", "/content/export_mobile.py", "--pth", best, "--out", MODEL_OUT]
if run(*export, "--no-index") or run(*export, "--only-index", "--extracted", f"/content/work/logs/{model_name}/extracted", "--wav-dir", WAV_DIR):
    raise RuntimeError("폰용 파일을 만들지 못했어요. 위의 첫 오류를 확인해 주세요. 학습은 저장돼 있어요.")
""", title=True),
    code("""
# @title 5. 폰과 같은 방식으로 들어 보기
semitones = 0  # @param {type:"slider", min:-12, max:12, step:1}
_src = Path("/content/work/compare/0_원래녹음.wav")
_src = _src if _src.exists() else sorted(WAV_DIR.glob("*.wav"))[0]
_code = f'''
import sys, librosa, soundfile as sf
sys.path.insert(0, "/content")
from rvc_onnx import OnnxVoice
v = OnnxVoice({str(MODEL_OUT)!r})
wav, _ = librosa.load({str(_src)!r}, sr=16000, mono=True, duration=15)
sf.write("/content/preview.wav", v.convert(wav, semitones={semitones}), v.sr)
'''
if run(PY, "-c", _code):
    raise RuntimeError("미리 듣기를 만들지 못했어요.")
print("폰용 파일로 바꾼 소리"); display(Audio("/content/preview.wav"))
print("\\n✓ 다 됐어요! 앱에 넣을 파일:", ", ".join(f"{n} ({(MODEL_OUT / n).stat().st_size / 1e6:.0f}MB)" for n in ("voice.onnx", "index.onnx", "contentvec.onnx")))
print("  위치:", "이 노트북의 Output → phone_files" if KAGGLE else f"구글 드라이브 → voice-tts/model/{model_name}")
""", title=True),
    code("""
# @title 6. (소리가 이상할 때만) 원인 찾기
# @markdown 켜고 이 칸만 실행하면 같은 녹음을 여러 방식으로 바꿔 들려줍니다. 어느 것부터 이상한지 알려 주세요. (3~5분)
find_cause = False  # @param {type:"boolean"}
if find_cause:
    run(PY, "-u", "/content/diagnose.py", "--src", sorted(WAV_DIR.glob("*.wav"))[0], "--pth", best, "--model", MODEL_OUT, "--out", "/content/diag", "--semitones", 0)
    for name, label in [("0_original", "원래 녹음"), ("A_applio", "A: 학습 도구 원래 방식"),
                        ("B_onnx_fp32vec_rmvpe", "B: 폰용 목소리 모델"),
                        ("C_onnx_int8vec_rmvpe", "C: + 폰용 말 분석"),
                        ("D_phone", "D: 폰과 똑같은 방식 (인덱스 없이)"),
                        ("E_phone_index", "E: 폰 + 인덱스 50%")]:
        if os.path.exists(f"/content/diag/{name}.wav"):
            print(label)
            display(Audio(f"/content/diag/{name}.wav"))
""", title=True),
    md("""
## 앱에 넣기
1. **voice.onnx** 와 **index.onnx** 를 폰에 내려받습니다. **contentvec.onnx**(약 380MB)는 모든 모델이 같이 쓰는 파일이라, 앱에 이미 모델이 있으면 안 받아도 됩니다.
2. 앱의 **"모델 파일 불러오기"** 로 받은 파일을 한꺼번에 고르고 **"모델 열기"** 를 누르세요. 예전 모델은 그대로 남고 새 모델로 따로 들어갑니다.
"""),
]

nb = {
    "cells": cells,
    "metadata": {
        "accelerator": "GPU",
        "colab": {"provenance": [], "gpuType": "T4"},
        "kernelspec": {"display_name": "Python 3", "name": "python3"},
        "language_info": {"name": "python"},
        # 캐글에서 열 때 GPU와 인터넷이 켜진 채로 시작
        "kaggle": {"accelerator": "nvidiaTeslaT4", "dataSources": [], "isGpuEnabled": True, "isInternetEnabled": True,
                   "language": "python", "sourceType": "notebook"},
    },
    "nbformat": 4,
    "nbformat_minor": 0,
}
(HERE / "train_my_voice.ipynb").write_text(json.dumps(nb, ensure_ascii=False, indent=1) + "\n", "utf-8")
print("wrote", HERE / "train_my_voice.ipynb")
