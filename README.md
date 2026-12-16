# voice-tts — 내 목소리 TTS 모바일 앱

내 목소리를 녹음하거나 음성 파일로 등록해 두면,

1. **TTS**: 글자를 내 목소리로 읽어 주고
2. **파일 변환**: 다른 녹음/음원 속 말소리를 말투는 그대로, 목소리만 내 목소리로 바꾸고
3. **실시간 변환**: 앱에 대고 말하면 바로 내 목소리로 바꿔 들려줍니다.

## 구조

```
[휴대폰 앱 (Expo, mobile/)]  ── HTTP / WebSocket ──>  [GPU 서버 (Python, voice_tts/)]
  녹음 · 파일 선택 · 재생                               목소리 등록 · Seed-VC 변환 · TTS
```

- 목소리 복제: [Seed-VC](https://github.com/Plachtaa/seed-vc) — 학습 없이 10~20초 목소리만으로 변환 (제로샷)
- TTS: 기본 한국어 TTS 목소리(edge-tts)로 읽은 뒤 Seed-VC로 내 목소리로 변환
- 실시간: 앱이 마이크 소리를 0.1초 단위로 서버에 보내고, 서버가 0.5초 블록마다 변환해 돌려줍니다.
  예상 지연은 약 0.6~1초(블록 + GPU 변환 + 네트워크)입니다.

> **알아 둘 점**: iOS·안드로이드는 앱이 일반 전화 통화 음성에 소리를 넣는 것을 막아 두었습니다.
> 그래서 실시간 변환은 앱 안에서(이어폰으로 듣기) 동작합니다. 통화에 쓰려면 앱 안에 인터넷 통화 기능을
> 따로 붙여야 합니다.

## 1. 서버 실행

NVIDIA GPU가 있는 PC나 클라우드 서버에서:

```bash
git clone https://github.com/Plachtaa/seed-vc third_party/seed-vc
pip install -r third_party/seed-vc/requirements.txt
pip install -r requirements.txt

export SEED_VC_DIR=./third_party/seed-vc
export VOICE_TTS_API_KEY=아무-비밀-문자열   # 선택이지만 외부에 열 때는 꼭 설정
uvicorn voice_tts.server:app --host 0.0.0.0 --port 8000
```

GPU 없이 앱 흐름만 시험하려면 `VOICE_TTS_ENGINE=passthrough` (소리를 바꾸지 않고 그대로 돌려줌).

| 환경 변수 | 기본값 | 설명 |
|---|---|---|
| `VOICE_TTS_ENGINE` | `seedvc` | `seedvc` 또는 `passthrough` |
| `SEED_VC_DIR` | `./third_party/seed-vc` | Seed-VC 클론 위치 |
| `VOICE_TTS_STEPS` | `25` | 변환 품질 (높을수록 느리고 좋음) |
| `VOICE_TTS_BASE_VOICE` | `ko-KR-SunHiNeural` | TTS 기본 목소리 |
| `VOICE_TTS_DATA` | `~/.voice-tts` | 목소리 프로필 저장 위치 |
| `VOICE_TTS_API_KEY` | (없음) | 설정하면 앱에서도 같은 키를 넣어야 함 |

### API

| 메서드 | 경로 | 내용 |
|---|---|---|
| GET | `/health` | 서버 상태 |
| GET/POST | `/profiles` | 목소리 목록 / 등록 (`name`, `files`) |
| DELETE | `/profiles/{name}` | 목소리 삭제 |
| POST | `/convert` | 음성 파일 → 내 목소리 wav (`profile`, `file`) |
| POST | `/tts` | 글자 → 내 목소리 wav (`profile`, `text`) |
| WS | `/realtime?profile=…` | 22050Hz 모노 PCM16 주고받기, 끝낼 때 텍스트 `end` |

## 2. 앱 실행

실시간 기능에 쓰는 `react-native-audio-api`는 Expo Go에서 돌지 않아 개발 빌드가 필요합니다.

```bash
cd mobile
npm install
npx expo run:android      # 또는 npx expo run:ios (Mac 필요)
```

앱의 "서버 연결"에 서버 주소(예: `http://192.168.0.10:8000`)를 넣으면 됩니다.

## 테스트

```bash
pip install -r requirements.txt
pytest
```
