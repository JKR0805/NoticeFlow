"""Fetch attachment bytes via a short-lived signed URL issued by Node.

The worker holds no Storage credentials. The service token only authorises the internal endpoint.
"""
import hashlib
from dataclasses import dataclass

import httpx


class IntegrityError(Exception):
    """Downloaded bytes did not match the recorded SHA-256."""


@dataclass(frozen=True)
class FetchedFile:
    data: bytes
    mime_type: str
    sha256: str


class NodeClient:
    def __init__(self, base_url: str, token: str, max_bytes: int, client: httpx.Client | None = None):
        self._base = base_url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {token}"}
        self._max_bytes = max_bytes
        self._http = client or httpx.Client(timeout=60)

    def fetch_attachment(self, attachment_id: str) -> FetchedFile:
        meta = self._http.post(
            f"{self._base}/internal/attachments/{attachment_id}/signed-url", headers=self._headers
        )
        meta.raise_for_status()
        info = meta.json()
        if info["file_size"] > self._max_bytes:
            raise ValueError(f"attachment {attachment_id} exceeds max size")
        body = self._http.get(info["url"])
        body.raise_for_status()
        data = body.content
        if len(data) > self._max_bytes:
            raise ValueError(f"attachment {attachment_id} exceeds max size")
        digest = hashlib.sha256(data).hexdigest()
        if digest != info["sha256"]:
            raise IntegrityError(f"sha256 mismatch for attachment {attachment_id}")
        return FetchedFile(data=data, mime_type=info["mime_type"], sha256=digest)
