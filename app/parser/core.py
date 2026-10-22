"""
Ядро парсера зависимостей (:class:`CodeDependencyParser`).

Объединяет файловый кэш (:mod:`parser.cache`), синтаксические экстракторы (:mod:`parser.extractors`),
резолверы путей (:mod:`parser.resolvers`) и графовые алгоритмы (:mod:`parser.graph_ops`)
в единый потокобезопасный фасад.
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any, Dict, List, Optional, Set, Tuple

from .cache import CACHE_SCHEMA_VERSION, FileMetadataCache
from .extractors import extract_file_imports
from .graph_ops import (
    compute_smart_bundle,
    find_cycles_iterative,
    get_transitive_related_nodes,
)
from .resolvers import PathResolver

logger = logging.getLogger(__name__)


class CodeDependencyParser:
    """
    Фасад парсера и анализатора графа межфайловых зависимостей проектов.

    :ivar root_dir: Абсолютный путь к базовой директории сканирования.
    :vartype root_dir: str
    :ivar cache_file: Абсолютный путь к файлу персистентного кэша.
    :vartype cache_file: str
    :ivar nodes: Словарь метаданных узлов графа с ключом ``rel_path``.
    :vartype nodes: Dict[str, Dict[str, Any]]
    :ivar edges: Список ориентированных дуг графа (``from -> to``).
    :vartype edges: List[Dict[str, str]]
    :ivar circular_edges: Кэшированный список циклических зависимостей.
    :vartype circular_edges: List[Dict[str, str]]
    """

    def __init__(
        self,
        root_dir: Optional[str] = None,
        cache_file: Optional[str] = None,
    ) -> None:
        """
        Инициализирует парсер зависимостей и его внутренние подсистемы.

        :param root_dir: Корневой путь к каталогу с проектами.
        :type root_dir: Optional[str]
        :param cache_file: Пользовательский путь к ``cache.json``.
        :type cache_file: Optional[str]
        """
        if root_dir is None:
            root_dir = os.getenv("CODE_DIR", "/projects")
        self.root_dir: str = os.path.abspath(root_dir)

        if cache_file:
            self.cache_file = os.path.abspath(cache_file)
        else:
            data_dir = os.getenv("DATA_DIR", os.path.join(os.path.dirname(__file__), "..", "data"))
            os.makedirs(data_dir, exist_ok=True)
            self.cache_file = os.path.abspath(os.path.join(data_dir, "cache.json"))

        self._lock: threading.RLock = threading.RLock()
        self._cache_mgr: FileMetadataCache = FileMetadataCache(self.cache_file)
        self._resolver: PathResolver = PathResolver(self.root_dir)

        self.nodes: Dict[str, Dict[str, Any]] = {}
        self.edges: List[Dict[str, str]] = []
        self.circular_edges: List[Dict[str, str]] = []

    @property
    def cache(self) -> Dict[str, Any]:
        """
        Свойство обратной совместимости для доступа к словарю кэша.

        :return: Словарь данных кэша.
        :rtype: Dict[str, Any]
        """
        return self._cache_mgr.data

    def is_safe_path(self, target_path: str) -> bool:
        """
        Проверяет, находится ли путь внутри разрешенной директории ``self.root_dir``.

        :param target_path: Проверяемый путь.
        :type target_path: str
        :return: ``True``, если путь безопасен.
        :rtype: bool
        """
        return self._resolver.is_safe_path(target_path)

    def get_group(self, filepath: str) -> str:
        """
        Делегирует определение архитектурной группы модуля резолверу путей.

        :param filepath: Путь к файлу.
        :type filepath: str
        :return: Строка архитектурной группы.
        :rtype: str
        """
        return self._resolver.get_group(filepath)

    def clear_cache(self) -> None:
        """
        Потокобезопасно очищает персистентный кэш метаданных файлов в памяти и на диске.
        """
        with self._lock:
            self._cache_mgr.data = {"version": CACHE_SCHEMA_VERSION, "files": {}}
            self._cache_mgr.save()

    def scan(
        self,
        exclude_dirs_list: Optional[List[str]] = None,
        extensions_list: Optional[List[str]] = None,
        exclude_files_list: Optional[List[str]] = None,
        target_dirs: Optional[List[str]] = None,
        force_rebuild: bool = False,
    ) -> None:
        """
        Выполняет потокобезопасное mtime-сканирование выбранных директорий проектов.

        :param exclude_dirs_list: Папки для исключения из обхода.
        :type exclude_dirs_list: Optional[List[str]]
        :param extensions_list: Разрешенные расширения файлов.
        :type extensions_list: Optional[List[str]]
        :param exclude_files_list: Суффиксы/подстроки имен файлов для пропуска.
        :type exclude_files_list: Optional[List[str]]
        :param target_dirs: Список выбранных каталогов проектов (относительно ``root_dir``).
        :type target_dirs: Optional[List[str]]
        :param force_rebuild: Если ``True``, игнорирует mtime-кэш и перепарсивает все файлы заново.
        :type force_rebuild: bool
        """
        exclude_dirs = set(exclude_dirs_list) if exclude_dirs_list else {
            "node_modules", ".next", ".git", "venv", "env",
            "build", ".dart_tool", "__pycache__", "dist", ".gradle", "ios", "android", "l10n",
        }
        allowed_extensions = set(extensions_list) if extensions_list else {
            ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".dart",
        }
        exclude_files = (
            [f.strip() for f in exclude_files_list if f.strip()]
            if exclude_files_list else ["freezed.dart", ".g.dart", "app_localizations_"]
        )

        scan_roots: List[str] = []
        if target_dirs:
            clean_targets = list(dict.fromkeys(d.strip() for d in target_dirs if d and d.strip()))
            for td in clean_targets:
                target_path = os.path.abspath(os.path.join(self.root_dir, td))
                if self._resolver.is_safe_path(target_path) and os.path.isdir(target_path):
                    scan_roots.append(target_path)
                else:
                    logger.warning("Пропущена небезопасная или отсутствующая директория: %s", td)

        if not scan_roots:
            scan_roots = [self.root_dir]

        with self._lock:
            if force_rebuild:
                self._cache_mgr.data = {"version": CACHE_SCHEMA_VERSION, "files": {}}

            self._resolver.clear_state()
            new_nodes: Dict[str, Dict[str, Any]] = {}
            new_edges: List[Dict[str, str]] = []

            # Шаг 1: Индексация файлов и извлечение сырых импортов
            for base_path in scan_roots:
                for root, dirs, files in os.walk(base_path):
                    dirs[:] = [d for d in dirs if d not in exclude_dirs and not d.startswith(".")]
                    for file in files:
                        if any(file.endswith(pattern) or pattern in file for pattern in exclude_files):
                            continue

                        ext = os.path.splitext(file)[1]
                        if ext not in allowed_extensions:
                            continue

                        full_path = os.path.join(root, file)
                        if not self._resolver.is_safe_path(full_path):
                            continue

                        rel_path = self._resolver.normalize_path(os.path.relpath(full_path, self.root_dir))

                        try:
                            mtime = os.path.getmtime(full_path)
                        except OSError:
                            mtime = 0.0

                        cached = None if force_rebuild else self._cache_mgr.get(rel_path, mtime)
                        if cached:
                            new_nodes[rel_path] = {
                                "id": rel_path,
                                "label": file,
                                "group": cached["group"],
                                "path": full_path,
                                "ext": ext,
                                "lines": cached["lines"],
                                "raw_imports": cached["raw_imports"],
                            }
                            continue

                        lines_count = 0
                        try:
                            with open(full_path, "rb") as f:
                                lines_count = sum(1 for _ in f)
                        except OSError:
                            pass

                        raw_imports = extract_file_imports(full_path, ext)
                        group_name = self._resolver.get_group(full_path)

                        node_data = {
                            "id": rel_path,
                            "label": file,
                            "group": group_name,
                            "path": full_path,
                            "ext": ext,
                            "lines": lines_count,
                            "raw_imports": raw_imports,
                        }

                        new_nodes[rel_path] = node_data
                        self._cache_mgr.set(
                            rel_path,
                            {
                                "mtime": mtime,
                                "lines": lines_count,
                                "group": group_name,
                                "raw_imports": raw_imports,
                            },
                        )

            if scan_roots == [self.root_dir]:
                self._cache_mgr.prune(set(new_nodes.keys()))

            self._cache_mgr.save()

            # Шаг 2: Разрешение путей и построение ориентированных рёбер
            seen_edges: Set[Tuple[str, str]] = set()
            for rel_path, info in new_nodes.items():
                resolved_targets: List[str] = []
                for imp in info["raw_imports"]:
                    resolved = self._resolver.resolve_import(info["path"], info["ext"], imp)
                    if resolved:
                        resolved_targets.append(resolved)

                for target in set(resolved_targets):
                    if target in new_nodes and target != rel_path:
                        edge_pair = (rel_path, target)
                        if edge_pair not in seen_edges:
                            seen_edges.add(edge_pair)
                            new_edges.append({"from": rel_path, "to": target})

            self.nodes = new_nodes
            self.edges = new_edges
            self.circular_edges = find_cycles_iterative(self.nodes, self.edges)

    def find_circular_dependencies(self) -> List[Dict[str, str]]:
        """
        Возвращает список циклических зависимостей текущего графа.

        :return: Список словарей ``{"from": u, "to": v}``.
        :rtype: List[Dict[str, str]]
        """
        with self._lock:
            return find_cycles_iterative(self.nodes, self.edges)

    def get_all_related_nodes(self, start_node: str) -> Set[str]:
        """
        Возвращает множество всех транзитивно связанных узлов (Upstream + Downstream).

        :param start_node: Идентификатор стартового файла.
        :type start_node: str
        :return: Множество ID связанных файлов.
        :rtype: Set[str]
        """
        with self._lock:
            return get_transitive_related_nodes(start_node, self.nodes, self.edges)

    def get_smart_bundle(
        self,
        start_node: str,
        max_depth: int = 4,
        pinned_nodes: Optional[List[str]] = None,
    ) -> List[str]:
        """
        Формирует изолированный состав Бандла без транзитивного захвата всего проекта через роутеры.

        :param start_node: Корневой файл бандла (``rel_path``).
        :type start_node: str
        :param max_depth: Максимальная глубина транзитивных импортов.
        :type max_depth: int
        :param pinned_nodes: Список закрепленных пользователем файлов.
        :type pinned_nodes: Optional[List[str]]
        :return: Упорядоченный список ``rel_path`` файлов бандла.
        :rtype: List[str]
        """
        with self._lock:
            return compute_smart_bundle(
                start_node=start_node,
                nodes=self.nodes,
                edges=self.edges,
                max_depth=max_depth,
                pinned_nodes=pinned_nodes,
            )

    def get_snapshot(self) -> Dict[str, Any]:
        """
        Возвращает потокобезопасный снимок графа (узлы, рёбра, циклы).

        :return: Словарь с ключами ``nodes``, ``edges``, ``circular_edges``.
        :rtype: Dict[str, Any]
        """
        with self._lock:
            return {
                "nodes": list(self.nodes.values()),
                "edges": list(self.edges),
                "circular_edges": list(self.circular_edges),
            }

    def get_nodes_map_copy(self) -> Dict[str, Dict[str, Any]]:
        """
        Возвращает потокобезопасную копию словаря узлов для операций экспорта.

        :return: Копия словаря ``self.nodes``.
        :rtype: Dict[str, Dict[str, Any]]
        """
        with self._lock:
            return dict(self.nodes)