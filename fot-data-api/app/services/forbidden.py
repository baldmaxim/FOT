"""Запрещённые для выдачи таблицы и поля — проверка при чтении.

Выдачу ключу сохраняет Node (``fot-server/src/services/data-api-schema.service.ts``)
и запрещённое туда не пускает. Здесь тот же список применяется к уже сохранённой
выдаче: строка, вставленная в ``data_api_key_tables`` до запрета или вручную,
служебные данные авторизации всё равно не отдаст (миграция 410).
Список держать в шаге с Node.
"""

from __future__ import annotations

import re

FORBIDDEN_TABLES = frozenset(
    {
        "data_api_keys",
        "data_api_key_tables",
        "data_api_request_logs",
        "audit_logs",
        "user_sessions",
        "refresh_tokens",
        "push_subscriptions",
        "web_push_subscriptions",
        "user_profiles",
        "telegram_link_tokens",
        "system_settings",
    }
)

FORBIDDEN_TABLE_PREFIXES = ("pg_", "sql_")

FORBIDDEN_TABLE_PATTERNS = (
    re.compile(r"^skud_events_\d", re.IGNORECASE),
    re.compile(r"_backup(_|$)", re.IGNORECASE),
)

FORBIDDEN_FIELD_NAMES = frozenset(
    {
        "totp_secret",
        "totp_secret_encrypted",
        "recovery_codes",
        "recovery_codes_encrypted",
        "password_hash",
        "password",
        "secret",
        "jwt",
        "token",
        "refresh_token",
        "access_token",
        "telegram_chat_id",
        "reset_token",
        "reset_token_expires",
        "token_version",
        "token_hash",
        "key_hash",
        "password_enc",
    }
)

FORBIDDEN_FIELD_PATTERNS = (
    re.compile(r"^encrypted_", re.IGNORECASE),
    re.compile(r"_encrypted$", re.IGNORECASE),
    re.compile(r"^secret_", re.IGNORECASE),
    re.compile(r"_secret$", re.IGNORECASE),
    re.compile(r"password", re.IGNORECASE),
    re.compile(r"(^|_)token(_|$)", re.IGNORECASE),
)


def is_forbidden_table(name: str) -> bool:
    lower = name.lower()
    if lower in FORBIDDEN_TABLES:
        return True
    if lower.startswith(FORBIDDEN_TABLE_PREFIXES):
        return True
    return any(p.search(lower) for p in FORBIDDEN_TABLE_PATTERNS)


def is_forbidden_field(name: str) -> bool:
    lower = name.lower()
    if lower in FORBIDDEN_FIELD_NAMES:
        return True
    return any(p.search(lower) for p in FORBIDDEN_FIELD_PATTERNS)


def allowed_fields_only(fields: list[str]) -> list[str]:
    return [f for f in fields if not is_forbidden_field(f)]
