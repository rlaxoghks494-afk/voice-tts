import io

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from voice_tts import audio
from voice_tts.config import Settings
from voice_tts.engines import PassthroughConverter
from voice_tts.server import create_app
from voice_tts.streaming import float_to_pcm16, pcm16_to_float
from voice_tts.tts import BaseTTS
from tests.conftest import tone


class FakeTTS(BaseTTS):
    def synthesize(self, text):
        return tone(1.0)


def make_client(tmp_path):
    s = Settings(data_dir=tmp_path, engine="passthrough")
    return TestClient(create_app(s, PassthroughConverter(), FakeTTS()))


def register(client, voice_files):
    files = [("files", (p.name, p.read_bytes(), "audio/wav")) for p in voice_files]
    return client.post("/profiles", data={"name": "me"}, files=files)


def test_full_flow(tmp_path, voice_files):
    c = make_client(tmp_path)
    assert c.get("/health").json()["ok"]
    r = register(c, voice_files)
    assert r.status_code == 200, r.text
    assert c.get("/profiles").json()[0]["name"] == "me"

    src = io.BytesIO()
    sf.write(src, tone(1.5), audio.TARGET_SR, format="WAV")
    r = c.post("/convert", data={"profile": "me"},
               files={"file": ("in.wav", src.getvalue(), "audio/wav")})
    assert r.status_code == 200 and r.headers["content-type"] == "audio/wav"
    y, sr = sf.read(io.BytesIO(r.content))
    assert sr == audio.TARGET_SR and abs(len(y) / sr - 1.5) < 0.01

    r = c.post("/tts", data={"profile": "me", "text": "안녕하세요"})
    assert r.status_code == 200
    assert c.post("/tts", data={"profile": "me", "text": "  "}).status_code == 400
    assert c.post("/tts", data={"profile": "nobody", "text": "hi"}).status_code == 404


def test_realtime_websocket(tmp_path, voice_files):
    c = make_client(tmp_path)
    register(c, voice_files)
    x = tone(1.0, 300.0)
    got = []
    with c.websocket_connect("/realtime?profile=me") as ws:
        ws.send_bytes(float_to_pcm16(x))
        ws.send_text("end")
        try:
            while True:
                got.append(pcm16_to_float(ws.receive_bytes()))
        except Exception:
            pass
    y = np.concatenate(got)
    assert len(y) >= len(x)


def test_api_key(tmp_path, voice_files, monkeypatch):
    monkeypatch.setenv("VOICE_TTS_API_KEY", "secret")
    c = make_client(tmp_path)
    assert c.get("/profiles").status_code == 401
    assert c.get("/profiles", headers={"x-api-key": "secret"}).status_code == 200
