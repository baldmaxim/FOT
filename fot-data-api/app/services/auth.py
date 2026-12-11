"""Аутентификация по API-ключу.

Формат токена: ``fot_<16-hex-prefix>_<48-hex-secret>``. Префикс — public id
для быстрого lookup, секрет проверяется по sha256(secret) в постоянном времени.
Идентичная схема используется в Express-сервисе при создании ключа.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from datetime import datetime, timezone

from fastapi import HTTPException, Request, status

from app.lib.postgres import execute, fetch_one
from app.models import ApiKey
from app.services.ip_allowlist import ip_allowed

_TOKEN_RE = re.compile(r"^fot_([0-9a-f]{16})_([0-9a-f]{48})$")


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _extract_bearer(request: Request) -> str:
    header = request.headers.get("authorization") or request.headers.get("Authorization")
    if not header:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing Authorization header")
    parts = header.strip().split()
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid Authorization header")
    return parts[1].strip()


async def authenticate(request: Request) -> ApiKey:
    """FastAPI-зависимость: проверяет Bearer-токен и возвращает объект ключа.

    Кладёт результат в request.state.api_key, чтобы middleware логирования и
    rate limiter могли его прочитать без повторного запроса в БД.
    """
    token = _extract_bearer(request)
    match = _TOKEN_RE.match(token)
    if not match:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token format")
    prefix, secret = match.group(1), match.group(2)

    # allowed_ips (миграция 410) — через to_jsonb: до миграции колонки нет, значение NULL — без ограничения.
    row = await fetch_one(
        """
        SELECT k.id, k.name, k.key_hash, k.rate_limit_per_minute, k.expires_at, k.revoked_at,
               to_jsonb(k) -> 'allowed_ips' AS allowed_ips
          FROM data_api_keys k
         WHERE k.key_prefix = %s
         LIMIT 1
        """,
        (prefix,),
    )
    if not row:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")

    expected = row.get("key_hash") or ""
    if not hmac.compare_digest(expected, _sha256_hex(secret)):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token")

    revoked_at = row.get("revoked_at")
    if revoked_at is not None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token revoked")

    expires_at = row.get("expires_at")
    if expires_at is not None and expires_at <= datetime.now(timezone.utc):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token expired")

    api_key = ApiKey(
        id=str(row["id"]),
        name=row.get("name") or "",
        rate_limit_per_minute=int(row.get("rate_limit_per_minute") or 60),
        revoked_at=revoked_at,
        expires_at=expires_at,
    )
    request.state.api_key = api_key

    # Разрешённые IP (миграция 410): задан список — ключ принимается только с этих адресов. request.client.host —
    # адрес клиента: uvicorn берёт его из X-Forwarded-For nginx (доверяет 127.0.0.1). Отказ пишется в журнал с id ключа.
    client_host = request.client.host if request.client else None
    if not ip_allowed(row.get("allowed_ips"), client_host):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="IP not allowed")

    # Обновляем last_used_at — best-effort, ошибки игнорируем.
    try:
        await execute(
            "UPDATE data_api_keys SET last_used_at = now() WHERE id = %s",
            (api_key.id,),
        )
    except Exception:  # noqa: BLE001
        pass

    return api_key
