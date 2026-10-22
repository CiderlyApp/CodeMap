"""
Инспектор файловой системы для интерактивного выбора каталогов на сервере.

Ограничивает обзор файловой системы заданной корневой директорией (jail/sandbox)
для предотвращения раскрытия структуры хост-системы (Path Traversal).
"""

from __future__ import annotations

import logging
import os
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)


def list_directory_entries(
    target_path: Optional[str] = None,
    base_jail: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Сканирует переданную директорию в пределах песочницы ``base_jail`` и возвращает подпапки.

    :param target_path: Запрашиваемый путь в файловой системе. Если ``None`` или выходит
        за пределы ``base_jail``, принудительно сбрасывается к ``base_jail``.
    :type target_path: Optional[str]
    :param base_jail: Корневая директория-песочница, выше которой навигация запрещена.
        По умолчанию берется из переменной окружения ``CODE_DIR`` (``/projects``).
    :type base_jail: Optional[str]
    :return: Словарь с текущим путем, родительской папкой, списком поддиректорий и флагом ошибки доступа.
    :rtype: Dict[str, Any]
    """
    if base_jail is None:
        base_jail = os.getenv("CODE_DIR", "/projects")

    real_jail = os.path.realpath(os.path.abspath(base_jail))
    raw_target = target_path if target_path else real_jail
    real_target = os.path.realpath(os.path.abspath(raw_target))

    try:
        is_inside_jail = os.path.commonpath([real_jail, real_target]) == real_jail
    except ValueError:
        is_inside_jail = False

    if not is_inside_jail or not os.path.isdir(real_target):
        real_target = real_jail

    entries: List[Dict[str, str]] = []
    access_error: Optional[str] = None

    if os.path.isdir(real_target):
        try:
            with os.scandir(real_target) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False) and not entry.name.startswith("."):
                            entries.append({
                                "name": entry.name,
                                "path": os.path.relpath(entry.path, real_jail),
                            })
                    except OSError:
                        continue
        except PermissionError:
            access_error = "Недостаточно прав для чтения каталога"
            logger.warning("Отказано в доступе при сканировании каталога: %s", real_target)
        except OSError as e:
            access_error = "Ошибка чтения каталога"
            logger.warning("Ошибка ввода-вывода при чтении %s: %s", real_target, e)

    entries.sort(key=lambda x: x["name"].lower())

    parent_path: Optional[str] = None
    if real_target != real_jail:
        parent_abs = os.path.dirname(real_target)
        parent_path = os.path.relpath(parent_abs, real_jail)

    return {
        "current_path": os.path.relpath(real_target, real_jail),
        "parent_path": parent_path,
        "directories": entries,
        "error": access_error,
    }