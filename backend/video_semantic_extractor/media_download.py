"""@type implementation
@purpose Validate and download bounded public media without importing product execution.
"""

from __future__ import annotations

import ipaddress
import os
import socket
from pathlib import Path
from urllib.parse import urlparse

import requests


def setting_int(name: str, default: int) -> int:
    """Read a positive integer environment setting."""
    value = int(os.getenv(name, str(default)))
    if value <= 0:
        raise ValueError(f"{name} must be positive")
    return value


def validate_public_url(url: str, allow_private: bool = False) -> str:
    """Reject credentials and non-public destinations that could enable SSRF."""
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("video_url must be an absolute HTTP(S) URL")
    if parsed.username or parsed.password:
        raise ValueError("video_url must not contain credentials")
    if allow_private:
        return url
    try:
        addresses = socket.getaddrinfo(parsed.hostname, parsed.port or 443, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError("video_url hostname could not be resolved") from exc
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0])
        if not ip.is_global:
            raise ValueError("video_url must resolve only to public addresses")
    return url


def download_video(url: str, destination: Path, max_bytes: int, timeout_sec: int) -> None:
    """Stream a public video to disk while enforcing a hard byte limit."""
    allow_private = os.getenv("CAPSULE_ALLOW_PRIVATE_URLS") == "1"
    validated = validate_public_url(url, allow_private)
    total = 0
    with requests.get(
        validated, stream=True, timeout=(5, timeout_sec), allow_redirects=False
    ) as response:
        if 300 <= response.status_code < 400:
            raise ValueError("redirect responses are not accepted")
        response.raise_for_status()
        declared = int(response.headers.get("content-length", "0"))
        if declared > max_bytes:
            raise ValueError("video exceeds download size limit")
        with destination.open("wb") as output:
            for chunk in response.iter_content(chunk_size=64 * 1024):
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("video exceeds download size limit")
                output.write(chunk)
    if total == 0:
        raise ValueError("downloaded video is empty")
