"""이어서 학습하기 전에 드라이브의 학습 상태(G, D)를 직접 열어 보고 고릅니다.

학습 도구(Applio)는 G나 D를 못 읽으면 오류 없이 1회부터 처음 학습을 시작합니다.
그러면 몇 시간 학습한 것이 사라진 것처럼 보이고, 드라이브 백업까지 처음 것으로 바뀔 수 있습니다.
그래서 학습 전에 여기서 먼저 열어 보고, 못 열면 멈춥니다.

  python checkpoint_check.py <드라이브 백업 폴더> <학습 폴더> <모델 이름> <목표 회차> [fresh-d]

fresh-d: D만 못 열 때 G는 그대로 이어 가고 D는 기본 모델에서 새로 시작 (학습 도구를 고쳐서 실행)

끝 코드: 0 = 이어서 학습(또는 백업이 없어 처음 학습), 2 = 멈춤 (이유를 화면에 출력)
학습 폴더에 .resume_epoch 파일로 이어서 시작하는 회차를 남깁니다.
"""

from __future__ import annotations

import re
import shutil
import sys
from pathlib import Path


def load(path: Path):
    import torch

    return torch.load(str(path), map_location="cpu", weights_only=True)


def epoch_of(path: Path, loader=load) -> int:
    """제대로 된 학습 상태면 회차를, 아니면 ValueError."""
    try:
        obj = loader(path)
    except Exception as e:  # 덜 써진 파일, 깨진 압축 등
        raise ValueError(f"열 수 없음 ({type(e).__name__}: {str(e)[:80]})") from e
    if not isinstance(obj, dict):
        raise ValueError("학습 상태 파일이 아님")
    it = obj.get("iteration")
    if not isinstance(it, int) or it < 1:
        raise ValueError("회차 정보 없음")
    if not obj.get("model"):
        raise ValueError("모델 가중치 없음")
    opt = obj.get("optimizer")
    if not isinstance(opt, dict) or not opt.get("param_groups"):
        raise ValueError("학습 진행 정보(optimizer) 없음")
    return it


def readable(backup: Path, kind: str, loader=load):
    """G 또는 D 후보(.pth, 옮기다 끊긴 .pth.tmp 포함) 중 제대로 열리는 것 전부 [(회차, 경로)]."""
    found, problems = [], []
    for p in sorted(backup.glob(f"{kind}_*.pth")) + sorted(backup.glob(f"{kind}_*.pth.tmp")):
        try:
            found.append((epoch_of(p, loader), p))
            print(f"  {p.name}: {found[-1][0]}회 ✓", flush=True)
        except ValueError as e:
            problems.append(f"{p.name}: {e}")
            print(f"  {p.name}: {e}", flush=True)
    return found, problems


def pick(gs, ds):
    """G와 D는 같은 회차끼리 써야 학습이 온전히 이어집니다. 같은 회차가 있으면 그중 가장 큰 것,
    없으면 회차 차이가 가장 작은 짝 중 낮은 쪽(덜 진행된 쪽에 맞춤)."""
    same = [(g, d) for g in gs for d in ds if g[0] == d[0]]
    if same:
        return max(same, key=lambda x: x[0][0])
    return min(((g, d) for g in gs for d in ds), key=lambda x: (abs(x[0][0] - x[1][0]), min(x[0][0], x[1][0])))


def newest_weight(backup: Path, model: str):
    best_w = None
    for p in backup.glob(f"{model}_*e_*s.pth"):
        m = re.fullmatch(re.escape(model) + r"_(\d+)e_(\d+)s\.pth", p.name)
        if m and p.stat().st_size and (best_w is None or int(m[1]) > best_w[0]):
            best_w = (int(m[1]), p)
    return best_w


def main(argv: list[str], loader=load) -> int:
    backup, logs, model, total = Path(argv[0]), Path(argv[1]), argv[2], int(argv[3])
    fresh_d = len(argv) > 4 and argv[4] == "fresh-d"
    logs.mkdir(parents=True, exist_ok=True)
    has_any = any(backup.glob("G_*.pth*")) or any(backup.glob("D_*.pth*"))
    if not has_any:
        print("드라이브에 저장된 학습 상태가 없어요. 처음부터 학습합니다.")
        (logs / ".resume_epoch").write_text("0")
        return 0
    print("드라이브의 학습 상태 확인:")
    gs, _ = readable(backup, "G", loader)
    ds, _ = readable(backup, "D", loader)
    if gs and not ds and fresh_d:
        ge, gp = max(gs, key=lambda x: x[0])
        if ge >= total:
            print(f"\n[멈춤] 이미 {ge}회까지 학습했어요. total_epoch를 {ge}보다 크게 바꿔 주세요.")
            return 2
        for p in list(logs.glob("G_*.pth")) + list(logs.glob("D_*.pth")):
            p.unlink()
        shutil.copy2(gp, logs / "G_2333333.pth")
        w = newest_weight(backup, model)
        if w and not (logs / w[1].name).exists():
            shutil.copy2(w[1], logs / w[1].name)
        (logs / ".resume_epoch").write_text(str(ge))
        (logs / ".fresh_d").write_text("1")
        print(f"\n✓ G {gp.name} ({ge}회)로 이어서 학습합니다. D는 기본 모델에서 새로 시작해요 (목소리 학습은 G에 들어 있어요).")
        return 0
    if not gs or not ds:
        bad = "G" if not gs else "D"
        print(f"\n[멈춤] {bad} 파일을 하나도 열 수 없어요. 이대로 학습하면 학습 도구가 몰래 1회부터 다시 시작합니다.")
        print("드라이브 voice-tts/train_backup 의 파일은 그대로 두었어요. 이 화면을 캡처해서 보내 주세요.")
        if bad == "D":
            print("G는 열려요. 위의 d_fresh_if_broken 를 켜고 다시 실행하면 G 회차부터 이어서 학습할 수 있어요 (D만 새로 시작).")
        return 2
    (ge, gp), (de, dp) = pick(gs, ds)
    if ge != de:
        print(f"\n참고: 같은 회차의 G·D 짝이 없어요. 가장 가까운 짝(G {ge}회, D {de}회)을 씁니다. 학습 도구는 G 회차({ge})부터 이어 갑니다.")
    if ge >= total:
        print(f"\n[멈춤] 이미 {ge}회까지 학습했어요. 더 하려면 위의 total_epoch를 {ge}보다 크게 (예: {ge + 100}) 바꿔 주세요.")
        return 2
    # 학습 도구는 G_2333333.pth / D_2333333.pth 이름으로 이어서 읽습니다
    for p in logs.glob("G_*.pth"):
        p.unlink()
    for p in logs.glob("D_*.pth"):
        p.unlink()
    shutil.copy2(gp, logs / "G_2333333.pth")
    shutil.copy2(dp, logs / "D_2333333.pth")
    w = newest_weight(backup, model)
    if w and not (logs / w[1].name).exists():
        shutil.copy2(w[1], logs / w[1].name)
    (logs / ".resume_epoch").write_text(str(ge))
    print(f"\n✓ 복원 완료: G {gp.name} ({ge}회), D {dp.name} ({de}회) → {ge + 1}회부터 이어서 학습합니다.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
