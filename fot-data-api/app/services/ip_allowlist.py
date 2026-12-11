"""Разрешённые IP ключа (миграция 410, ``data_api_keys.allowed_ips``).

Точные адреса IPv4/IPv6, без подсетей. Список не задан или пуст — без ограничения,
как у ключей до миграции. Задан, а адрес клиента не определён — не пускать.
Зеркало Node: ``fot-server/src/utils/ip-allowlist.ts``.
"""

from __future__ import annotations

import ipaddress
from typing import Any

IpAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


def _normalize(raw: Any) -> IpAddress | None:
    if raw is None:
        return None
    try:
        ip = ipaddress.ip_address(str(raw).strip())
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def ip_allowed(allowed: Any, client_host: str | None) -> bool:
    if not isinstance(allowed, list):
        return True
    entries = [ip for ip in (_normalize(item) for item in allowed) if ip is not None]
    if not entries:
        return True
    client = _normalize(client_host)
    return client is not None and client in entries
