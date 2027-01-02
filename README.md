# voice-tts — 폰 안에서 도는 내 목소리 앱

내 목소리 모델을 한 번 만들어 두면, **인터넷이나 서버 없이 폰(안드로이드) 안에서**

1. **TTS**: 글자를 내 목소리로 읽어 주고
2. **파일 변환**: 녹음이나 음원 속 말소리를 말투는 그대로, 목소리만 내 목소리로 바꾸고
3. **[실시간 변환](mobile/SPEAKER_KO.md)** 기능은 이어폰에서 약 0.5~1초 뒤 소리를 들려줍니다. 스피커 모드에서는 길게 말한 다음 약 1.2초 쉬면 모아 둔 음성을 재생합니다.

> [통화 팝업](mobile/CALLS_KO.md)은 내 목소리로 시작합니다. 기본 전화는 국내 폴드8 안드로이드 17 수화기에서만 실험적으로 변환을 시도합니다. 기본 전화와 인터넷 통화에서 원음이 들리거나 소리가 끊길 수 있습니다. 상대방과 사전에 시험하세요.

## 어떻게 동작하나요

```
[한 번만] 캐글·콜랩(무료 GPU)                     [매번] 폰 앱 (onnxruntime-react-native)
 내 녹음 5~10분 ─▶ RVC 학습 ─▶ ONNX 4개 ─────▶  16kHz 음성
                                               ├─ contentvec.onnx : 말 내용 특징
                                               ├─ swift.onnx      : 음높이
                                               └─ voice.onnx      : 내 목소리로 합성 (40kHz)
```

- 학습은 [Applio](https://github.com/IAHispano/Applio)(MIT, RVC v2)을 씁니다. 노트북은 검증한 커밋(`a8e5ad4`)으로 고정되어 있습니다.
- TTS는 폰에 들어 있는 한국어 TTS(구글/삼성)로 읽은 뒤 내 목소리로 바꿉니다 (`mobile/modules/phone-tts`).
- 실시간은 0.4초 블록 + 0.8초 앞 문맥으로 변환하고 블록 경계를 크로스페이드로 잇습니다.

## 1. 내 목소리 모델 만들기 (캐글 또는 콜랩, 무료, 폰 브라우저로 가능)

`colab/train_my_voice.ipynb` 하나로 둘 다 됩니다. 녹음은 m4a 그대로 올리면 되고, 합쳐서 10~30분이 좋습니다.

- **캐글 (추천):** 폰을 꺼도 계속 돕니다. 캐글에 노트북 올리기 → Add Input으로 녹음 넣기 → GPU T4 x2, Internet On → Save Version → Save & Run All.
- **콜랩:** 드라이브 `voice-tts/dataset`에 녹음 넣기 → 런타임 유형 T4 GPU → 모두 실행. 화면을 켜 두어야 합니다.

멈추면 다시 실행해 마지막 저장부터 이어집니다. 학습에 안 쓴 녹음으로 25회마다 남긴 목소리를 비교해 가장 닮은 회차로 `voice.onnx`, `contentvec.onnx`, `index.onnx`를 만듭니다. 순서는 노트북 맨 위에 있습니다.

## 2. 앱 설치

**PC가 없어도 됩니다.** 저장소에 코드를 올리면 GitHub Actions가 APK를 자동으로 만듭니다.

1. 폰 브라우저로 GitHub 저장소 → **Releases → 최신 APK (latest-apk)** 를 엽니다.
2. `voice-tts.apk` 를 눌러 받고 설치합니다 (처음 한 번 "출처를 알 수 없는 앱 설치"를 허용해야 합니다).

PC가 있다면 `cd mobile && npm install && npx expo run:android` 로도 됩니다. (Expo Go로는 안 됩니다.)

앱에서 **모델 파일 불러오기** → 받은 파일을 한꺼번에 고르면 끝입니다.

## 개발

```bash
# 앱 계산 로직 (가짜 ONNX 모델로 onnxruntime-node에서 검사)
cd mobile && npm test && npm run typecheck
# Colab 기준 구현
pip install -r requirements-dev.txt && pytest
# colab/*.py 를 고쳤으면 노트북 다시 만들기
python colab/build_notebook.py
```

| 위치 | 내용 |
|---|---|
| `colab/` | 학습 노트북, ONNX 내보내기, 폰과 같은 계산의 파이썬 기준 구현 |
| `mobile/src/voice/` | 폰 안 변환 엔진 (engine), 블록 처리 (stream), 실시간 (useRealtime) |
| `mobile/modules/phone-tts/` | 안드로이드 기본 TTS → wav 파일 (Kotlin) |
