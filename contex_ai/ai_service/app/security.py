"""Shared-secret protection for internal endpoints (info.md §14, §17)."""
import hmac
import os

from fastapi import Header, HTTPException


def require_internal_token(x_internal_token: str | None = Header(default=None)) -> None:
    expected = os.environ.get("AI_INTERNAL_TOKEN", "")
    # Fail closed: without a configured token nothing is accepted.
    if not expected or not x_internal_token:
        raise HTTPException(status_code=401, detail="unauthorized")
    if not hmac.compare_digest(x_internal_token.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")
