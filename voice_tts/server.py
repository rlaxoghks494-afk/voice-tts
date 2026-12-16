"""모바일 앱이 접속하는 API 서버.

실행:  uvicorn voice_tts.server:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import io
import os
import secrets
import tempfile
from pathlib import Path

from fastapi import (Depends, FastAPI, File, Form, Header, HTTPException, UploadFile,
                     WebSocket, WebSocketDisconnect)
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response

from . import audio, __version__
from .config import Settings, get_settings
from .engines import VoiceConverter, get_converter
from .profiles import ProfileStore
from .streaming import StreamProcessor, float_to_pcm16, pcm16_to_float
from .tts import BaseTTS, EdgeTTS, speak_as


def create_app(settings: Settings | None = None, converter: VoiceConverter | None = None,
               base_tts: BaseTTS | None = None) -> FastAPI:
    settings = settings or get_settings()
    converter = converter or get_converter(settings)
    base_tts = base_tts or EdgeTTS(settings.base_tts_voice)
    store = ProfileStore(settings.profiles_dir)
    api_key = os.environ.get("VOICE_TTS_API_KEY")

    app = FastAPI(title="voice-tts", version=__version__)

    def check_key(x_api_key: str | None = Header(default=None)) -> None:
        if api_key and not (x_api_key and secrets.compare_digest(x_api_key, api_key)):
            raise HTTPException(401, "API 키가 맞지 않습니다.")

    def wav_response(x) -> Response:
        buf = io.BytesIO()
        import soundfile as sf

        sf.write(buf, x, audio.TARGET_SR, format="WAV", subtype="PCM_16")
        return Response(buf.getvalue(), media_type="audio/wav")

    def profile_or_404(name: str):
        try:
            return store.get(name)
        except (KeyError, ValueError) as e:
            raise HTTPException(404, str(e))

    async def save_uploads(files: list[UploadFile], tmp: Path) -> list[Path]:
        paths = []
        for i, f in enumerate(files):
            suffix = Path(f.filename or "").suffix or ".wav"
            p = tmp / f"upload_{i}{suffix}"
            p.write_bytes(await f.read())
            paths.append(p)
        return paths

    @app.get("/health")
    def health():
        return {"ok": True, "version": __version__, "engine": settings.engine}

    @app.get("/profiles", dependencies=[Depends(check_key)])
    def list_profiles():
        return [{"name": p.name, "seconds": p.seconds, "sources": p.sources} for p in store.list()]

    @app.post("/profiles", dependencies=[Depends(check_key)])
    async def create_profile(name: str = Form(...), files: list[UploadFile] = File(...)):
        with tempfile.TemporaryDirectory() as tmp:
            paths = await save_uploads(files, Path(tmp))
            try:
                p = await run_in_threadpool(store.create, name, paths)
            except ValueError as e:
                raise HTTPException(400, str(e))
        return {"name": p.name, "seconds": p.seconds, "sources": p.sources}

    @app.get("/profiles/{name}/reference", dependencies=[Depends(check_key)])
    def get_reference(name: str):
        p = profile_or_404(name)
        return Response(p.reference.read_bytes(), media_type="audio/wav")

    @app.delete("/profiles/{name}", dependencies=[Depends(check_key)])
    def delete_profile(name: str):
        profile_or_404(name)
        store.delete(name)
        return {"deleted": name}

    @app.post("/convert", dependencies=[Depends(check_key)])
    async def convert(profile: str = Form(...), file: UploadFile = File(...)):
        p = profile_or_404(profile)
        with tempfile.TemporaryDirectory() as tmp:
            (src,) = await save_uploads([file], Path(tmp))
            x = await run_in_threadpool(audio.load, src)
        try:
            y = await run_in_threadpool(converter.convert, x, p.reference)
        except RuntimeError as e:
            raise HTTPException(500, str(e))
        return wav_response(audio.normalize(y))

    @app.post("/tts", dependencies=[Depends(check_key)])
    async def tts(profile: str = Form(...), text: str = Form(...)):
        p = profile_or_404(profile)
        try:
            y = await run_in_threadpool(speak_as, text, p.reference, base_tts, converter)
        except ValueError as e:
            raise HTTPException(400, str(e))
        except RuntimeError as e:
            raise HTTPException(500, str(e))
        return wav_response(y)

    @app.websocket("/realtime")
    async def realtime(ws: WebSocket, profile: str, key: str | None = None):
        """바이너리 메시지: 22050Hz 모노 PCM16. 텍스트 "end": 남은 소리 내보내고 종료."""
        if api_key and not (key and secrets.compare_digest(key, api_key)):
            await ws.close(code=4401)
            return
        try:
            p = store.get(profile)
        except (KeyError, ValueError):
            await ws.close(code=4404)
            return
        await ws.accept()
        proc = StreamProcessor(converter, p.reference)
        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    return
                if msg.get("bytes"):
                    blocks = await run_in_threadpool(proc.feed, pcm16_to_float(msg["bytes"]))
                elif msg.get("text") == "end":
                    for b in await run_in_threadpool(proc.flush):
                        await ws.send_bytes(float_to_pcm16(b))
                    await ws.close()
                    return
                else:
                    continue
                for b in blocks:
                    await ws.send_bytes(float_to_pcm16(b))
        except WebSocketDisconnect:
            return

    return app


app = create_app()
