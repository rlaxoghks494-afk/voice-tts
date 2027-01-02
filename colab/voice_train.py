"""끊겨도 이어지는 목소리 학습 + 가장 닮은 회차 고르기. Applio 폴더 안에서 Applio 가상환경 파이썬으로 실행합니다.

  python voice_train.py train   --model 이름 --total 300 --store <저장 폴더> --wavs <녹음 폴더> --work <작업 폴더>
  python voice_train.py compare --model 이름 --store <저장 폴더> --work <작업 폴더>

학습 도구(Applio)는 학습 상태(G, D)를 못 읽으면 오류 없이 1회부터 다시 시작합니다.
그래서 여기서 먼저 검사하고, 하나도 못 열면 처음부터 다시 하지 않고 멈춥니다.

저장 폴더/train_backup/<모델>/
  resume_v3/a, b    학습 상태. 번갈아 덮어써서, 저장하다 끊겨도 나머지 한쪽은 온전합니다.
                    (새 파일을 만들고 지우면 드라이브 휴지통이 가득 차서, 같은 파일에 덮어씁니다)
  dataset.bin       잘라 둔 녹음과 분석 결과 (tar. 캐글이 자동으로 풀지 않게 이름만 .bin). 이어서 할 때 같은 데이터로 바로 시작합니다.
  <모델>_*e_*s.pth  회차별 목소리. 마지막에 비교해서 가장 닮은 것을 고릅니다.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
from pathlib import Path

SR = 40000
BATCH = 8
CANDIDATE_EVERY = 25   # 회차별 목소리를 남기는 간격
SLOTS = ("a", "b")
DATA_ITEMS = ("sliced_audios", "f0", "f0_voiced", "extracted", "filelist.txt", "holdout.txt", "config.json", "model_info.json")


def say(text: str) -> None:
    print(text, flush=True)


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 22):
            h.update(chunk)
    return h.hexdigest()


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def copy_over(src: Path, dst: Path) -> str:
    """같은 파일에 덮어쓰고, 다시 읽어 확인합니다."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    with open(src, "rb") as a, open(dst, "wb") as b:
        shutil.copyfileobj(a, b, 1 << 22)
        b.flush()
        os.fsync(b.fileno())
    want = digest(src)
    if digest(dst) != want:
        raise OSError(f"{dst.name} 저장 확인 실패")
    return want


# ---------- 학습 상태 저장과 복원 ----------

def epoch_of(path: Path) -> int:
    """제대로 된 학습 상태면 회차를 돌려주고, 아니면 오류를 냅니다."""
    import torch

    obj = torch.load(str(path), map_location="cpu", weights_only=True)
    opt = obj["optimizer"]
    if not obj["model"] or not opt.get("state") or any("initial_lr" not in g for g in opt["param_groups"]):
        raise ValueError("학습 정보가 빠져 있음")
    if not isinstance(obj["iteration"], int) or obj["iteration"] < 1:
        raise ValueError("회차 정보 없음")
    return obj["iteration"]


def save_state(backup: Path, folder: Path, epoch: int, step: int) -> None:
    root = backup / "resume_v3"
    now = {s: read_json(root / s / "state.json").get("epoch", 0) for s in SLOTS}
    slot = root / min(SLOTS, key=lambda s: now[s])  # 더 오래된 쪽에 덮어씁니다
    slot.mkdir(parents=True, exist_ok=True)
    (slot / "state.json").write_text("{}", "utf-8")  # 다 쓰기 전에는 못 쓰는 상태로 표시
    hashes = {k: copy_over(folder / f"{k}_2333333.pth", slot / f"{k}.pth") for k in ("G", "D")}
    (slot / "state.json").write_text(json.dumps({"epoch": epoch, "step": step, "hash": hashes}), "utf-8")
    say(f"[저장] {epoch}회까지 저장했어요. 지금 끊겨도 {epoch + 1}회부터 이어져요.")


def find_state(homes: list[Path], tmp: Path, fresh_d: bool = False):
    """가장 많이 학습된 온전한 G·D 짝 (회차, G, D). 저장된 것이 없으면 None, 있는데 못 열면 RuntimeError."""
    found = []  # (예상 회차, G, D, 해시)
    for home in homes:
        for s in SLOTS:
            d = home / "resume_v3" / s
            st = read_json(d / "state.json")
            if st.get("epoch"):
                found.append((st["epoch"], d / "G.pth", d / "D.pth", st["hash"]))
            elif (d / "G.pth").exists():
                say(f"[확인] {s}: 저장하다 끊긴 파일이라 건너뜁니다.")
        for d in sorted((home / "resume_v2").glob("e*")):  # 예전 '이어서 학습' 노트북이 만든 것
            st = read_json(d / "complete.json")
            if st.get("epoch"):
                found.append((st["epoch"], d / "G_2333333.pth", d / "D_2333333.pth",
                              {"G": st["hash"].get("G_2333333.pth"), "D": st["hash"].get("D_2333333.pth")}))
        for g in sorted(home.glob("G_*.pth")):  # 예전 학습 노트북이 만든 것
            found.append((0, g, g.with_name("D" + g.name[1:]), {}))
    if not found and not any((h / "resume_v3").exists() for h in homes):
        return None
    if not found:  # 첫 저장이 끝나기 전에 끊긴 경우
        say("[확인] 끝까지 저장된 학습 상태가 아직 없어요. 처음부터 학습합니다.")
        return None
    good, only_g = [], []
    tmp.mkdir(parents=True, exist_ok=True)
    for i, (_, g, d, want) in enumerate(sorted(found, key=lambda x: -x[0])):
        epochs, local = {}, {}
        for k, src in (("G", g), ("D", d)):
            try:
                local[k] = tmp / f"{i}_{k}.pth"
                shutil.copyfile(src, local[k])
                if want.get(k) and digest(local[k]) != want[k]:
                    raise ValueError("저장할 때와 내용이 다름")
                epochs[k] = epoch_of(local[k])
            except Exception as e:  # 덜 써진 파일, 깨진 파일 등
                say(f"[확인] {src.parent.name}/{src.name}: 쓸 수 없음 ({type(e).__name__}: {str(e)[:100]})")
        if len(epochs) == 2 and epochs["G"] == epochs["D"]:
            say(f"[확인] {g.parent.name}: {epochs['G']}회 ✓")
            good.append((epochs["G"], local["G"], local["D"]))
            if want:
                break  # 해시까지 맞는 가장 높은 회차
            continue
        if len(epochs) == 2:
            say(f"[확인] {g.parent.name}: G {epochs['G']}회, D {epochs['D']}회로 서로 달라 쓰지 않아요.")
        if "G" in epochs:
            only_g.append((epochs["G"], local["G"], None))
    if good:
        return max(good, key=lambda x: x[0])
    if only_g and fresh_d:
        return max(only_g, key=lambda x: x[0])
    hint = " G는 열려요. 3번 칸의 d_fresh_if_broken 를 켜면 G 회차부터 이어 갈 수 있어요." if only_g else ""
    raise RuntimeError("저장된 학습 상태를 열 수 없어요. 처음부터 다시 하지 않고 멈췄고, 파일은 그대로 두었어요." + hint)


# ---------- 녹음 준비 ----------

def core(work: Path, *args: str) -> None:
    subprocess.run([sys.executable, "core.py", *args], check=True,
                   env=dict(os.environ, APPLIO_LOGS_DIR=str(work / "logs"), PYTHONUNBUFFERED="1", MPLBACKEND="Agg"))


def choose_holdout(lines: list[str]) -> list[str]:
    """학습에 쓰지 않고 남겨 둘 조각 (전체의 5%, 최대 12개). 회차끼리 공정하게 비교하는 데 씁니다."""
    import numpy as np

    own = [x for x in lines if not Path(x.split("|")[0]).name.startswith("mute")]
    n = min(12, len(own) // 20)
    if n < 3:
        return []  # 녹음이 짧으면(약 3분 미만) 모두 학습에 씁니다
    ok = []
    for x in sorted(own, key=lambda x: hashlib.sha256(Path(x.split("|")[0]).name.encode()).hexdigest()):
        f0 = np.load(x.split("|")[3])
        if len(f0) >= 200 and (f0 > 0).mean() > 0.3:  # 2초 이상, 말소리가 있는 조각
            ok.append(x)
        if len(ok) == n:
            break
    return ok


def prepare(model: str, wavs: Path, work: Path, backup: Path, homes: list[Path]) -> Path:
    folder = work / "logs" / model
    files = sorted(p for p in wavs.iterdir() if p.is_file())
    key = hashlib.sha256(json.dumps([str(folder), SR, [digest(p) for p in files]]).encode()).hexdigest()
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    seen = False
    for home in homes:
        info = read_json(home / "dataset.json")
        seen = seen or bool(info)
        if info.get("key") != key:
            continue
        local = work / "dataset.bin"
        try:
            shutil.copyfile(home / "dataset.bin", local)
            if digest(local) != info["hash"]:
                raise ValueError("저장할 때와 내용이 다름")
            with tarfile.open(local) as t:
                t.extractall(folder, filter="data")
            say("[녹음] 지난번에 준비해 둔 녹음 데이터를 그대로 씁니다.")
            if home != backup:
                copy_over(local, backup / "dataset.bin")
                (backup / "dataset.json").write_text(json.dumps(info), "utf-8")
            return folder
        except Exception as e:
            say(f"[녹음] 준비해 둔 데이터를 못 읽어 다시 만들어요 ({str(e)[:100]})")
            shutil.rmtree(folder, ignore_errors=True)
            folder.mkdir(parents=True)
        finally:
            local.unlink(missing_ok=True)
    if seen:
        say("[녹음] 녹음이 지난번과 달라요. 지금 있는 녹음으로 다시 준비합니다.")
    cores = str(min(64, os.cpu_count() or 2))
    common = ("--model-name", model, "--sample-rate", str(SR), "--cpu-cores", cores)
    core(work, "preprocess", *common, "--dataset-path", str(wavs), "--cut-preprocess", "Automatic")
    if not any((folder / "sliced_audios").glob("*.wav")):
        raise RuntimeError("녹음에서 말소리를 찾지 못했어요. 녹음이 너무 작거나 비어 있지 않은지 확인해 주세요.")
    core(work, "extract", *common, "--f0-method", "rmvpe", "--gpu", "0", "--embedder-model", "contentvec")
    pieces, done = len(list((folder / "sliced_audios").glob("*.wav"))), len(list((folder / "extracted").glob("*.npy")))
    if not (folder / "filelist.txt").exists() or done < pieces * 0.95:
        raise RuntimeError(f"녹음 분석이 끝나지 않았어요 ({done}/{pieces}). 위의 첫 오류를 확인해 주세요.")
    finish_dataset(folder, backup, work, key)
    return folder


def finish_dataset(folder: Path, backup: Path, work: Path, key: str) -> None:
    lines = (folder / "filelist.txt").read_text("utf-8").splitlines()
    held = choose_holdout(lines)
    (folder / "holdout.txt").write_text("\n".join(held), "utf-8")
    (folder / "filelist.txt").write_text("\n".join(x for x in lines if x not in set(held)), "utf-8")
    say(f"[녹음] 학습 조각 {len(lines) - len(held)}개, 비교용으로 남겨 둔 조각 {len(held)}개")
    local = work / "dataset.bin"
    with tarfile.open(local, "w") as t:
        for name in DATA_ITEMS:
            if (folder / name).exists():
                t.add(folder / name, name)
    (backup / "dataset.json").write_text("{}", "utf-8")
    h = copy_over(local, backup / "dataset.bin")
    (backup / "dataset.json").write_text(json.dumps({"key": key, "hash": h}), "utf-8")
    local.unlink()


# ---------- 학습 도구 안에서 불리는 부분 (train_resume_ko.py 가 import) ----------

class NoState(Exception):
    pass


_clock = {"saved": time.time(), "epoch": time.time()}


def restore(folder: str, net_g, optim_g, net_d, optim_d, pretrain_d: str, batches: int):
    """G·D를 빠짐없이 복원합니다. 하나라도 안 맞으면 1회부터 다시 시작하지 않고 멈춥니다."""
    import torch
    from rvc.train.utils import replace_keys_in_dict

    want = int(os.environ["RESUME_FROM"])
    if not want:
        raise NoState("처음부터 학습")

    def weights(model, w):
        w = replace_keys_in_dict(w, ".weight_v", ".parametrizations.weight.original1")
        w = replace_keys_in_dict(w, ".weight_g", ".parametrizations.weight.original0")
        getattr(model, "module", model).load_state_dict(w, strict=True)

    try:
        scaler = {}
        for kind, net, opt in (("D", net_d, optim_d), ("G", net_g, optim_g)):
            p = Path(folder) / f"{kind}_2333333.pth"
            if kind == "D" and not p.exists():  # D만 새로 시작 (d_fresh_if_broken)
                weights(net, torch.load(pretrain_d, map_location="cpu", weights_only=True)["model"])
                for g in opt.param_groups:
                    g.setdefault("initial_lr", g["lr"])
                continue
            ck = torch.load(str(p), map_location="cpu", weights_only=True)
            if ck["iteration"] != want:
                raise ValueError(f"{kind}가 {want}회가 아니라 {ck['iteration']}회")
            weights(net, ck["model"])
            opt.load_state_dict(ck["optimizer"])
            scaler = ck.get("scaler") or scaler
        torch.manual_seed(1234 + want)  # 이어 할 때마다 같은 구간만 다시 고르지 않도록
        say(f"[이어서] {want}회까지의 학습을 불러왔어요. {want + 1}회부터 시작합니다.")
        return want + 1, want * batches, scaler
    except Exception as e:
        say(f"[멈춤] 학습 상태를 불러오지 못했어요: {type(e).__name__}: {e}")
        os._exit(3)


def due(epoch: int, total: int) -> tuple[bool, bool]:
    """(지금 저장할지, 시간이 다 돼 멈출지)"""
    now = time.time()
    took, _clock["epoch"] = now - _clock["epoch"], now
    stop_at = float(os.environ.get("STOP_AT") or 0)
    stop = bool(stop_at) and now + took * 1.5 > stop_at and epoch < total
    save = stop or epoch >= total or now - _clock["saved"] >= float(os.environ["SAVE_SECONDS"])
    return save, stop


def after_epoch(folder: str, epoch: int, step: int, weights: list[str], save: bool) -> None:
    backup = Path(os.environ["BACKUP_DIR"])
    try:
        if save:
            save_state(backup, Path(folder), epoch, step)
            _clock["saved"] = time.time()
        for w in weights:
            copy_over(Path(w), backup / Path(w).name)
    except OSError as e:  # 드라이브가 잠깐 안 되거나 가득 참: 학습은 계속하고 다음에 다시 저장
        say(f"[저장 실패] {e}\n  저장 공간(약 4GB 필요)을 확인해 주세요. 바로 앞에 저장한 것은 그대로 있어요.")


def patch_trainer(src: str) -> str:
    """고정한 Applio 버전의 train.py에서 불러오기와 저장 부분만 바꿉니다."""
    def swap(start: str, end: str, new: str) -> None:
        nonlocal src
        if src.count(start) != 1 or src.count(end) != 1 or src.index(start) > src.index(end):
            raise RuntimeError("학습 도구 버전이 달라요. 2번 칸을 다시 실행해 주세요.")
        src = src[:src.index(start)] + new + src[src.index(end):]

    swap("        _, _, _, epoch_str, scaler_dict = load_checkpoint(", "    except Exception as e:\n        epoch_str = 1\n",
         "        import voice_train as vt\n"
         "        epoch_str, global_step, scaler_dict = vt.restore(\n"
         "            experiment_dir, net_g, optim_g, net_d, optim_d, pretrainD, len(train_loader))\n\n")
    swap("        # Save weights every N epochs\n", "        # Check completion\n",
         "        import voice_train as vt\n"
         "        vt_save, vt_stop = vt.due(epoch, custom_total_epoch)\n"
         "        if vt_save:\n"
         "            for vt_k, vt_n, vt_o in ((\"G\", net_g, optim_g), (\"D\", net_d, optim_d)):\n"
         "                save_checkpoint(vt_n, vt_o, config.train.learning_rate, epoch,\n"
         "                                os.path.join(experiment_dir, vt_k + \"_2333333.pth\"), scaler)\n"
         "        if (epoch % save_every_epoch == 0 or vt_stop) and epoch < custom_total_epoch:\n"
         "            model_add.append(os.path.join(experiment_dir, f\"{model_name}_{epoch}e_{global_step}s.pth\"))\n\n")
    anchor = "        if done:\n            # Clean-up process IDs from config.json\n"
    swap(anchor, anchor,
         "        vt.after_epoch(experiment_dir, epoch, global_step, model_add, vt_save)\n"
         "        if vt_stop:\n"
         "            vt.say(f\"[시간 제한] {epoch}회까지 저장하고 멈췄어요. 같은 이름으로 다시 실행하면 이어집니다.\")\n"
         "            os._exit(0)\n\n")
    compile(src, "train_resume_ko.py", "exec")
    return src


def train(a) -> None:
    import torch

    if not re.fullmatch(r"[A-Za-z0-9_-]+", a.model):
        raise RuntimeError("model_name 은 영어, 숫자, _ 만 써 주세요.")
    backup = a.store / "train_backup" / a.model
    backup.mkdir(parents=True, exist_ok=True)
    homes = [backup] + [h for h in a.previous if h.is_dir()]
    tmp = a.work / "check"
    state = find_state(homes, tmp, a.fresh_d)
    start = state[0] if state else 0
    for home in homes[1:]:  # 캐글: 지난 실행의 회차별 목소리도 이어받습니다
        for w in home.glob(f"{a.model}_*e_*s.pth"):
            if not (backup / w.name).exists():
                copy_over(w, backup / w.name)
    folder = prepare(a.model, a.wavs, a.work, backup, homes)
    if state:
        for k, p in zip("GD", state[1:]):
            if p:
                shutil.move(str(p), folder / f"{k}_2333333.pth")
    shutil.rmtree(tmp, ignore_errors=True)
    if start >= a.total:
        if homes[1:] and state:
            save_state(backup, folder, start, 0)
        say(f"[완료] 이미 {start}회까지 학습했어요. 더 하려면 total_epoch 를 {start}보다 크게 바꿔 주세요.")
        return
    from rvc.lib.tools.pretrained_selector import pretrained_selector

    pg, pd = pretrained_selector("HiFi-GAN", SR)
    if not a.no_pretrained and not all(p and os.path.isfile(p) for p in (pg, pd)):
        raise RuntimeError("기본 모델 파일이 없어요. 2번 칸을 다시 실행해 주세요.")
    if a.no_pretrained:
        pg = pd = ""
    if not torch.cuda.is_available() and not a.allow_cpu:
        raise RuntimeError("GPU가 꺼져 있어요. T4 GPU를 고른 뒤 다시 실행해 주세요.")
    trainer = Path("rvc/train/train_resume_ko.py")
    trainer.write_text(patch_trainer(Path("rvc/train/train.py").read_text("utf-8")), "utf-8")
    shutil.copyfile(__file__, trainer.with_name("voice_train.py"))
    say(f"[학습] {start + 1}회 → {a.total}회")
    env = dict(os.environ, APPLIO_LOGS_DIR=str(a.work / "logs"), RESUME_FROM=str(start), BACKUP_DIR=str(backup),
               SAVE_SECONDS=str(a.save_minutes * 60), STOP_AT=str(a.stop_at or ""), PYTHONUNBUFFERED="1", MPLBACKEND="Agg")
    # 인자 순서는 고정한 Applio 버전 core.py 의 run_train_script 와 같습니다
    cmd = [sys.executable, "-u", str(trainer), a.model, str(a.every), str(a.total), pg, pd, "0" if torch.cuda.is_available() else "-",
           str(BATCH), str(SR), "True", "True", "False", "False", "HiFi-GAN", "False"]
    if subprocess.run(cmd, env=env).returncode:
        raise RuntimeError("학습이 중간에 멈췄어요. 다시 실행하면 마지막 저장부터 이어집니다. 또 멈추면 위의 첫 오류를 보내 주세요.")
    got = max((read_json(backup / "resume_v3" / s / "state.json").get("epoch", 0) for s in SLOTS), default=0)
    if got <= start:
        raise RuntimeError("학습은 돌았지만 저장을 확인하지 못했어요. 저장 공간을 확인해 주세요.")
    say(f"[학습 끝] {got}회까지 저장했어요.")


# ---------- 가장 닮은 회차 고르기 ----------

def weights_by_epoch(backup: Path, model: str) -> list[tuple[int, Path]]:
    out = {}
    for p in sorted(backup.glob(f"{model}_*e_*s.pth"), key=lambda p: p.stat().st_mtime):
        m = re.fullmatch(re.escape(model) + r"_(\d+)e_(\d+)s\.pth", p.name)
        if m and p.stat().st_size:
            out[int(m[1])] = p
    return sorted(out.items())


def compare(a) -> None:
    """학습에 안 쓴 내 녹음을 각 회차로 다시 만들어, 원래 녹음과 소리(닮음)·말 내용(발음)·낮은 울림(따뜻함)이 얼마나 다른지 잽니다."""
    import numpy as np
    import soundfile as sf
    import torch
    from rvc.lib.algorithm.synthesizers import Synthesizer
    from rvc.lib.utils import load_embedding
    from rvc.train.mel_processing import mel_spectrogram_torch
    from scipy.signal import resample_poly

    backup, folder = a.store / "train_backup" / a.model, a.work / "logs" / a.model
    cands = weights_by_epoch(backup, a.model)
    if not cands:
        raise RuntimeError("학습된 목소리가 아직 없어요. 3번 칸을 먼저 실행해 주세요.")
    out = a.work / "compare"
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    held = (folder / "holdout.txt").read_text("utf-8").splitlines() if (folder / "holdout.txt").exists() else []
    if a.epoch:
        cands = [c for c in cands if c[0] == a.epoch]
        if not cands:
            raise RuntimeError(f"{a.epoch}회 목소리가 없어요. use_epoch 를 0으로 두면 자동으로 골라요.")
    if a.epoch or not held:
        if not held:
            say("[비교] 녹음이 짧아 비교용 조각이 없어요. 마지막 회차를 씁니다.")
        (out / "best.txt").write_text(str(cands[-1][1]), "utf-8")
        say(f"[선택] {cands[-1][0]}회")
        return
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    vec = load_embedding("contentvec").to(dev).eval().float()

    def mel(y):
        return mel_spectrogram_torch(y, 2048, 125, SR, 400, 2048, 0.0, None)

    def low(ys):
        """따뜻함: 전체 크기에 비해 낮은 소리(80~160, 160~320, 320~640Hz)가 얼마나 있는지 (dB)"""
        p = sum(torch.stft(y.squeeze(), 4096, 1024, window=torch.hann_window(4096, device=dev), return_complex=True)
                .abs().pow(2).sum(1) for y in ys)
        hz = torch.arange(len(p), device=dev) * SR / 4096
        return [10 * torch.log10(p[(hz >= a) & (hz < 2 * a)].sum() / p[hz >= 80].sum() + 1e-9).item() for a in (80, 160, 320)]

    def content(y):
        x = resample_poly(y.squeeze().cpu().numpy(), 2, 5).astype(np.float32)
        return vec(torch.from_numpy(x)[None].to(dev))["last_hidden_state"][0]

    clips = []
    with torch.no_grad():
        for line in held:
            wav, feat, f0c, f0, _ = line.split("|")
            ph = np.repeat(np.load(feat), 2, axis=0)
            c, f = np.load(f0c), np.load(f0)
            y, _ = sf.read(wav, dtype="float32")
            t = min(len(ph), len(c), len(f), len(y) // 400)
            y = torch.from_numpy(y[: t * 400])[None].to(dev)
            clips.append((torch.from_numpy(ph[:t]).float()[None].to(dev), torch.tensor([t], device=dev),
                          torch.from_numpy(c[:t]).long()[None].to(dev), torch.from_numpy(f[:t]).float()[None].to(dev),
                          y, mel(y), content(y)))
    rows, first, low_ref = [], {}, low([c[4] for c in clips])
    for epoch, path in cands:
        cpt = torch.load(str(path), map_location="cpu", weights_only=True)
        cpt["config"][-3] = cpt["weight"]["emb_g.weight"].shape[0]
        net = Synthesizer(*cpt["config"], use_f0=True, text_enc_hidden_dim=768, vocoder="HiFi-GAN")
        net.load_state_dict(cpt["weight"], strict=False)
        net = net.float().eval().to(dev)
        near, said, made = [], [], []
        with torch.no_grad():
            for i, (ph, n, c, f, y, m, v) in enumerate(clips):
                torch.manual_seed(i)
                o = net.infer(ph, n, c, f, torch.tensor([0], device=dev))[0].squeeze(1)[:, : y.shape[1]].float()
                o_mel = mel(o)
                near.append((o_mel - m[..., : o_mel.shape[-1]]).abs().mean().item())
                made.append(o)
                w = content(o)
                k = min(len(w), len(v))
                said.append(1 - torch.cosine_similarity(w[:k], v[:k], dim=-1).mean().item())
                if i == 0:
                    first[epoch] = o.squeeze().cpu().numpy()
        warm = [a - b for a, b in zip(low(made), low_ref)]
        rows.append((epoch, float(np.mean(near)), float(np.mean(said)), float(np.mean(np.abs(warm))), path))
        del net
    # 세 가지를 같은 비중으로. 낮은 울림은 0에 가까우면 비율이 튀어서 귀로 구분하기 어려운 0.5dB를 더합니다
    lo = [max(1e-9, min(r[i] for r in rows)) for i in (1, 2, 3)]
    rows = sorted(((r[1] / lo[0] + r[2] / lo[1] + (r[3] + 0.5) / (lo[2] + 0.5)) / 3, *r) for r in rows)
    say(f"[비교] 학습에 안 쓴 내 녹음 {len(clips)}조각으로 잰 결과 (숫자가 작을수록 원래 목소리에 가까워요)")
    for _, epoch, near, said, warm, _ in sorted(rows, key=lambda r: r[1]):
        say(f"  {epoch:>4}회  목소리 차이 {near:.4f}  발음 차이 {said:.4f}  낮은 울림 차이 {warm:.1f}dB" + ("  ← 선택" if epoch == rows[0][1] else ""))
    sf.write(out / "0_원래녹음.wav", clips[0][4].squeeze().cpu().numpy(), SR)
    for rank, r in enumerate(rows[:2], 1):
        sf.write(out / f"{rank}_{r[1]}회.wav", first[r[1]], SR)
    if rows[0][1] == cands[-1][0] and len(cands) > 1:
        say("  마지막 회차가 가장 가까워요. total_epoch 를 100쯤 늘려 이어서 학습하면 더 닮아질 수 있어요.")
    (out / "best.txt").write_text(str(rows[0][5]), "utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=("train", "compare"))
    ap.add_argument("--model", required=True)
    ap.add_argument("--store", required=True, type=Path)
    ap.add_argument("--work", required=True, type=Path)
    ap.add_argument("--wavs", type=Path)
    ap.add_argument("--total", type=int, default=300)
    ap.add_argument("--every", type=int, default=CANDIDATE_EVERY)
    ap.add_argument("--save-minutes", type=float, default=10)
    ap.add_argument("--stop-at", type=float, default=0, help="이 시각(유닉스 초) 전에 저장하고 멈춤. 0이면 제한 없음")
    ap.add_argument("--previous", type=Path, nargs="*", default=[], help="캐글: 지난 실행 결과의 train_backup/<모델> 폴더")
    ap.add_argument("--fresh-d", action="store_true")
    ap.add_argument("--epoch", type=int, default=0, help="compare: 자동으로 고르지 않고 이 회차를 씀")
    ap.add_argument("--allow-cpu", action="store_true", help="시험용")
    ap.add_argument("--no-pretrained", action="store_true", help="시험용")
    a = ap.parse_args()
    try:
        (train if a.what == "train" else compare)(a)
        return 0
    except (RuntimeError, subprocess.CalledProcessError) as e:
        say(f"\n[멈춤] {e}")
        return 2


if __name__ == "__main__":
    sys.path.insert(0, os.getcwd())
    sys.exit(main())
