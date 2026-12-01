"""@type implementation
@purpose Expose secure remote-video capsule generation through FastAPI.
@dependencies pipeline.py
"""

from __future__ import annotations

import tempfile
from contextlib import nullcontext
from pathlib import Path

import requests
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .media_download import download_video, validate_public_url
from .media_download import setting_int as _setting_int
from .pipeline import CapsuleBuilder, ExtractionError, whisper_transcriber
from .product_execution import ProductNotReady, configured_builder
from .schema import VideoCapsule

__all__ = ["create_app", "download_video", "validate_public_url"]


class CapsuleRequest(BaseModel):
    """Validated request body for remote extraction."""

    model_config = ConfigDict(extra="forbid")
    video_url: str = Field(min_length=8, max_length=2048)


def create_app(builder: CapsuleBuilder | None = None) -> FastAPI:
    """Create an API application, optionally injecting an extractor for tests."""
    app = FastAPI(title="Video Semantic Capsule API", version="1.0.0")
    transcriber = whisper_transcriber("tiny")

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/capsule", response_model=VideoCapsule)
    def capsule_endpoint(payload: CapsuleRequest) -> VideoCapsule:
        max_bytes = _setting_int("CAPSULE_MAX_DOWNLOAD_BYTES", 500_000_000)
        timeout_sec = _setting_int("CAPSULE_DOWNLOAD_TIMEOUT_SEC", 120)
        try:
            with (nullcontext(builder) if builder is not None else configured_builder(transcriber=transcriber)) as capsule_builder, tempfile.TemporaryDirectory(prefix="capsule-download-") as directory:
                local_path = Path(directory) / "input.video"
                download_video(payload.video_url, local_path, max_bytes, timeout_sec)
                return capsule_builder.build(local_path)
        except ProductNotReady as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except (ValueError, requests.RequestException) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ExtractionError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    return app


app = create_app()
