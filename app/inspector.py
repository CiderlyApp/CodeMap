"""
Инспектор файловой системы для интерактивного выбора каталогов на сервере/хосте.

Поддерживает необязательную «песочницу» (``base_jail``), ограничивающую
навигацию заданной директорией. Все проверки путей выполняются через
:func:`os.path.realpath`, что защищает от обхода через ``..`` и симлинки.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional


def _is_within_jail(path: str, jail: str) -> bool:
    """
    Проверяет, что ``path`` (после раскрытия симлинков) лежит внутри ``jail``.

    :param path: Проверяемый путь.
    :param jail: Корневая директория-песочница.
    :return: ``True``, если путь находится внутри песочницы, иначе ``False``.
    """
    try:
        real_jail = os.path.realpath(jail)
        real_path = os.path.realpath(path)
        return os.path.commonpath([real_jail, real_path]) == real_jail
    except (ValueError, OSError):
        return False


def list_directory_entries(
    target_path: Optional[str] = None,
    base_jail: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Сканирует директорию и возвращает подпапки для навигатора UI.

    Если задан ``base_jail``, навигация ограничена этой песочницей:

    * ``target_path`` вне песочницы (включая симлинки и ``..``) откатывается к её корню;
    * ``parent_path`` на корне песочницы равен ``None`` — UI не предложит «выйти наверх»;
    * подкаталоги-симлинки, ведущие за пределы песочницы, скрываются из листинга;
    * несуществующая песочница даёт пустой ответ (доступ ко всему ``/`` не выдаётся);
    * относительный ``target_path`` разрешается от корня песочницы.

    Args:
        target_path: Путь в файловой системе. При ``None`` берётся корень песочницы
            (или ``/``, если песочница не задана).
        base_jail: Корневая директория-песочница. При ``None`` ограничение не применяется
            (поведение совместимо с прежней версией).

    Returns:
        Словарь с ключами ``current_path``, ``parent_path`` и ``directories``.
    """
    # ---- 1. Применение песочницы к target_path ----
    if base_jail is not None:
        jail_abs = os.path.abspath(base_jail)
        if not os.path.isdir(jail_abs):
            return {
                "current_path": jail_abs,
                "parent_path": None,
                "directories": [],
            }
        real_jail: Optional[str] = os.path.realpath(jail_abs)

        if not target_path or not target_path.strip():
            abs_path = real_jail
        else:
            if os.path.isabs(target_path):
                candidate = os.path.abspath(target_path)
            else:
                candidate = os.path.abspath(os.path.join(real_jail, target_path))

            if os.path.isdir(candidate) and _is_within_jail(candidate, real_jail):
                abs_path = os.path.realpath(candidate)
            else:
                abs_path = real_jail
    else:
        real_jail = None
        abs_path = os.path.abspath(target_path) if target_path else os.path.abspath(os.sep)
        if not os.path.isdir(abs_path):
            abs_path = os.path.abspath(os.sep)

    # ---- 2. Листинг подкаталогов с фильтрацией побегов за песочницу ----
    entries: List[Dict[str, str]] = []
    try:
        with os.scandir(abs_path) as it:
            for entry in it:
                if not entry.is_dir() or entry.name.startswith("."):
                    continue
                if real_jail is not None and not _is_within_jail(entry.path, real_jail):
                    continue
                entries.append({"name": entry.name, "path": entry.path})
    except OSError:
        # PermissionError, FileNotFoundError, NotADirectoryError и гонки —
        # возвращаем пустой листинг вместо 500.
        pass

    entries.sort(key=lambda x: x["name"].lower())

    # ---- 3. Родительский путь с учётом песочницы ----
    if real_jail is not None and os.path.realpath(abs_path) == real_jail:
        parent_path: Optional[str] = None
    else:
        parent_path = os.path.dirname(abs_path)
        if parent_path == abs_path:
            parent_path = None

    return {
        "current_path": abs_path,
        "parent_path": parent_path,
        "directories": entries,
    }