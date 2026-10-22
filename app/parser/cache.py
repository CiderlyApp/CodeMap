"""
Модуль управления персистентным mtime-кэшем метаданных файлов.

Обеспечивает версионированную загрузку, атомарное сохранение через временный файл
и очистку устаревших записей кэша.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any, Dict, Optional, Set

logger = logging.getLogger(__name__)

#: Текущая версия схемы кэша. При изменении структуры старый кэш автоматически сбрасывается.
CACHE_SCHEMA_VERSION: int = 3


class FileMetadataCache:
    """
    Менеджер файлового кэша для хранения результатов парсинга по времени модификации (mtime).

    :ivar cache_file: Абсолютный путь к JSON-файлу кэша на диске.
    :vartype cache_file: str
    :ivar data: Внутренний словарь кэша со структурой ``{"version": int, "files": Dict[str, Any]}``.
    :vartype data: Dict[str, Any]
    """

    def __init__(self, cache_file: str) -> None:
        """
        Инициализирует менеджер кэша и загружает данные с диска.

        :param cache_file: Путь к файлу ``cache.json``.
        :type cache_file: str
        """
        self.cache_file: str = os.path.abspath(cache_file)
        self.data: Dict[str, Any] = self.load()

    def load(self) -> Dict[str, Any]:
        """
        Загружает и валидирует JSON-кэш с диска.

        Если файл отсутствует, поврежден или имеет устаревшую версию схемы,
        возвращает пустую структуру кэша.

        :return: Словарь данных кэша.
        :rtype: Dict[str, Any]
        """
        default_cache: Dict[str, Any] = {"version": CACHE_SCHEMA_VERSION, "files": {}}
        if os.path.exists(self.cache_file):
            try:
                with open(self.cache_file, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if (
                    isinstance(loaded, dict)
                    and loaded.get("version") == CACHE_SCHEMA_VERSION
                    and isinstance(loaded.get("files"), dict)
                ):
                    return loaded
            except (OSError, json.JSONDecodeError) as e:
                logger.warning("Не удалось загрузить кэш %s (пересоздание): %s", self.cache_file, e)
        return default_cache

    def save(self) -> None:
        """
        Атомарно сохраняет текущее состояние кэша на диск через временный PID-файл.
        """
        try:
            os.makedirs(os.path.dirname(self.cache_file), exist_ok=True)
            tmp_file = f"{self.cache_file}.tmp.{os.getpid()}"
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(self.data, f, indent=2, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_file, self.cache_file)
        except OSError as e:
            logger.error("Ошибка сохранения кэша %s: %s", self.cache_file, e)

    def get(self, rel_path: str, current_mtime: float) -> Optional[Dict[str, Any]]:
        """
        Возвращает кэшированные метаданные файла, если его ``mtime`` не изменился.

        :param rel_path: Нормализованный относительный путь к файлу.
        :type rel_path: str
        :param current_mtime: Текущее время модификации файла.
        :type current_mtime: float
        :return: Словарь метаданных или ``None`` при промахе кэша.
        :rtype: Optional[Dict[str, Any]]
        """
        files_map = self.data.setdefault("files", {})
        cached = files_map.get(rel_path)
        if cached and cached.get("mtime") == current_mtime:
            return cached
        return None

    def set(self, rel_path: str, entry: Dict[str, Any]) -> None:
        """
        Обновляет запись о файле в кэше.

        :param rel_path: Нормализованный относительный путь к файлу.
        :type rel_path: str
        :param entry: Словарь метаданных (``mtime``, ``lines``, ``group``, ``raw_imports``).
        :type entry: Dict[str, Any]
        """
        self.data.setdefault("files", {})[rel_path] = entry

    def prune(self, valid_keys: Set[str]) -> None:
        """
        Удаляет из кэша записи о файлах, которые более не существуют на диске.

        :param valid_keys: Множество актуальных относительных путей после полного сканирования.
        :type valid_keys: Set[str]
        """
        files_map = self.data.setdefault("files", {})
        stale_keys = set(files_map.keys()) - valid_keys
        for k in stale_keys:
            del files_map[k]