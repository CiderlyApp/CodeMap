"""
Модуль статического анализа зависимостей исходного кода.

Обеспечивает потокобезопасный парсинг зависимостей, разрешение путей импортов
(JavaScript/TypeScript, Python, Dart/Flutter), версионированное инкрементальное
mtime-кэширование, дедупликацию связей и итеративную детекцию циклов.
"""

from __future__ import annotations

import ast
import json
import logging
import os
import re
import threading
from collections import deque
from typing import Any, Dict, List, Optional, Set, Tuple

logger = logging.getLogger(__name__)

#: Текущая версия схемы кэша. При изменении структуры кэш автоматически сбрасывается.
CACHE_SCHEMA_VERSION: int = 2


class CodeDependencyParser:
    """
    Парсер и анализатор ориентированного графа межфайловых зависимостей проектов.

    Использует реентерабельную блокировку (:class:`threading.RLock`) для защиты
    состояния графа при параллельном чтении из веб-воркеров и фоновом пересканировании.

    :ivar root_dir: Абсолютный путь к базовой директории сканирования (например, ``/projects``).
    :vartype root_dir: str
    :ivar cache_file: Абсолютный путь к файлу персистентного кэша ``cache.json``.
    :vartype cache_file: str
    :ivar nodes: Словарь метаданных узлов графа с ключом ``rel_path``.
    :vartype nodes: Dict[str, Dict[str, Any]]
    :ivar edges: Список ориентированных дуг графа ``{"from": str, "to": str}``.
    :vartype edges: List[Dict[str, str]]
    :ivar circular_edges: Кэшированный список рёбер, образующих циклические зависимости.
    :vartype circular_edges: List[Dict[str, str]]
    :ivar cache: Содержимое персистентного кэша метаданных файлов.
    :vartype cache: Dict[str, Any]
    """

    def __init__(
        self,
        root_dir: Optional[str] = None,
        cache_file: Optional[str] = None,
    ) -> None:
        """
        Инициализирует экземпляр парсера зависимостей.

        :param root_dir: Корневой путь к каталогу с проектами. Если ``None``,
            считывается переменная окружения ``CODE_DIR`` (по умолчанию ``/projects``).
        :type root_dir: Optional[str]
        :param cache_file: Пользовательский путь к ``cache.json``.
        :type cache_file: Optional[str]
        """
        if root_dir is None:
            root_dir = os.getenv("CODE_DIR", "/projects")
        self.root_dir: str = os.path.abspath(root_dir)
        self.nodes: Dict[str, Dict[str, Any]] = {}
        self.edges: List[Dict[str, str]] = []
        self.circular_edges: List[Dict[str, str]] = []
        self._lock: threading.RLock = threading.RLock()
        self._dart_package_names: Dict[str, Optional[str]] = {}

        if cache_file:
            self.cache_file = os.path.abspath(cache_file)
        else:
            data_dir = os.getenv(
                "DATA_DIR",
                "/app/data" if os.path.exists("/app/data") else os.path.join(os.path.dirname(__file__), "data"),
            )
            os.makedirs(data_dir, exist_ok=True)
            self.cache_file = os.path.join(data_dir, "cache.json")

        self.cache: Dict[str, Any] = self._load_cache()

    def _normalize_path(self, path_str: str) -> str:
        """
        Нормализует путь к файлу, заменяя обратные слеши Windows на прямые POSIX-слеши.

        :param path_str: Исходный путь к файлу.
        :type path_str: str
        :return: Нормализованный путь с разделителями ``/``.
        :rtype: str
        """
        return path_str.replace("\\", "/")

    def _is_safe_path(self, target_path: str) -> bool:
        """
        Проверяет, не выходит ли целевой путь за пределы песочницы ``self.root_dir``.

        Использует :func:`os.path.realpath` для защиты от атак через символьные ссылки и ``../``.

        :param target_path: Проверяемый путь в файловой системе.
        :type target_path: str
        :return: ``True``, если путь находится внутри ``self.root_dir``, иначе ``False``.
        :rtype: bool
        """
        try:
            real_root = os.path.realpath(self.root_dir)
            real_target = os.path.realpath(target_path)
            return os.path.commonpath([real_root, real_target]) == real_root
        except ValueError:
            return False

    def _load_cache(self) -> Dict[str, Any]:
        """
        Загружает и валидирует ``cache.json`` с диска.

        При несовпадении версии схемы :data:`CACHE_SCHEMA_VERSION` или повреждении JSON
        возвращает чистую структуру кэша.

        :return: Десериализованный словарь кэша.
        :rtype: Dict[str, Any]
        """
        default_cache: Dict[str, Any] = {"version": CACHE_SCHEMA_VERSION, "files": {}}
        if os.path.exists(self.cache_file):
            try:
                with open(self.cache_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if (
                    isinstance(data, dict)
                    and data.get("version") == CACHE_SCHEMA_VERSION
                    and isinstance(data.get("files"), dict)
                ):
                    return data
            except (OSError, json.JSONDecodeError) as e:
                logger.warning("Не удалось загрузить кэш %s (будет пересоздан): %s", self.cache_file, e)
        return default_cache

    def _save_cache(self) -> None:
        """
        Атомарно сохраняет текущее состояние кэша на диск через временный PID-файл.
        """
        try:
            os.makedirs(os.path.dirname(self.cache_file), exist_ok=True)
            tmp_file = f"{self.cache_file}.tmp.{os.getpid()}"
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(self.cache, f, indent=2, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_file, self.cache_file)
        except OSError as e:
            logger.error("Ошибка сохранения кэша %s: %s", self.cache_file, e)

    def _get_dart_package_name(self, project_root: str) -> Optional[str]:
        """
        Извлекает имя Dart/Flutter пакета из файла ``pubspec.yaml`` в корне проекта.

        Результат кэшируется в памяти на время работы парсера.

        :param project_root: Абсолютный путь к корневой папке проекта.
        :type project_root: str
        :return: Имя пакета из директивы ``name:`` или ``None``.
        :rtype: Optional[str]
        """
        if project_root in self._dart_package_names:
            return self._dart_package_names[project_root]

        pubspec_path = os.path.join(project_root, "pubspec.yaml")
        pkg_name: Optional[str] = None
        if os.path.isfile(pubspec_path):
            try:
                with open(pubspec_path, "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        m = re.match(r"^\s*name\s*:\s*([a-zA-Z0-9_]+)", line)
                        if m:
                            pkg_name = m.group(1)
                            break
            except OSError:
                pass

        self._dart_package_names[project_root] = pkg_name
        return pkg_name

    def get_group(self, filepath: str) -> str:
        """
        Определяет архитектурный слой (группу) файла на основе сегментов пути от корня проекта.

        Ищет первый архитектурный маркер в пути, чтобы избежать ложных срабатываний
        на вложенных папках.

        :param filepath: Абсолютный путь к файлу.
        :type filepath: str
        :return: Идентификатор слоя в формате ``проект/маркер/подгруппа`` или имя проекта.
        :rtype: str
        """
        if not self._is_safe_path(filepath):
            return "root"

        rel_path = self._normalize_path(os.path.relpath(filepath, self.root_dir))
        parts = rel_path.split("/")

        if len(parts) > 1:
            project_prefix = parts[0]
            markers = {
                "screens", "pages", "features", "services",
                "components", "app", "controllers", "routes",
            }
            for idx, segment in enumerate(parts[1:], start=1):
                if segment in markers and idx + 1 < len(parts):
                    return f"{project_prefix}/{segment}/{parts[idx + 1]}"
            return project_prefix
        return "root"

    def resolve_js_path(self, current_file: str, import_str: str) -> Optional[str]:
        """
        Разрешает пути JavaScript/TypeScript импортов (относительные и алиас ``@/``).

        Проверяет кандидатов как в ``src/``, так и в корне проекта, поддерживает
        ESM-импорты с явно указанным расширением ``.js`` (отображая их на ``.ts``/``.tsx``).

        :param current_file: Абсолютный путь к исходному файлу.
        :type current_file: str
        :param import_str: Строка спецификатора импорта.
        :type import_str: str
        :return: Относительный нормализованный путь к целевому файлу или ``None``.
        :rtype: Optional[str]
        """
        if not import_str:
            return None

        rel_to_root = self._normalize_path(os.path.relpath(current_file, self.root_dir))
        project_folder = rel_to_root.split("/")[0]
        project_root = os.path.join(self.root_dir, project_folder)

        candidates_base: List[str] = []
        if import_str.startswith("@/"):
            sub_path = import_str[2:]
            candidates_base.append(os.path.join(project_root, "src", sub_path))
            candidates_base.append(os.path.join(project_root, sub_path))
        elif import_str.startswith("."):
            candidates_base.append(os.path.abspath(os.path.join(os.path.dirname(current_file), import_str)))
        else:
            return None

        extensions = (
            "", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
            "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
        )

        for base_search in candidates_base:
            stripped_base = re.sub(r"\.(js|jsx|mjs|cjs)$", "", base_search)
            for candidate in dict.fromkeys((base_search, stripped_base)):
                for ext in extensions:
                    test_path = candidate + ext
                    if os.path.isfile(test_path) and self._is_safe_path(test_path):
                        return self._normalize_path(os.path.relpath(test_path, self.root_dir))
        return None

    def resolve_py_path(self, current_file: str, import_spec: str) -> Optional[str]:
        """
        Сопоставляет строковый спецификатор импорта Python с физическим модулем или пакетом.

        Различает относительные импорты (с ведущими точками, разрешаются относительно
        директории текущего файла) и абсолютные (разрешаются от корня проекта и ``src/``).

        :param current_file: Абсолютный путь к исходному файлу Python.
        :type current_file: str
        :param import_spec: Строка импорта (например, ``app.services`` или ``..utils``).
        :type import_spec: str
        :return: Относительный нормализованный путь к файлу Python или ``None``.
        :rtype: Optional[str]
        """
        if not import_spec:
            return None

        rel_to_root = self._normalize_path(os.path.relpath(current_file, self.root_dir))
        project_folder = rel_to_root.split("/")[0]
        project_root = os.path.join(self.root_dir, project_folder)

        level = len(import_spec) - len(import_spec.lstrip("."))
        clean_mod = import_spec.lstrip(".")
        parts = [p for p in clean_mod.split(".") if p]

        possible_paths: List[str] = []

        if level > 0:
            base_dir = os.path.dirname(current_file)
            for _ in range(level - 1):
                base_dir = os.path.dirname(base_dir)
            if parts:
                possible_paths.append(os.path.join(base_dir, *parts) + ".py")
                possible_paths.append(os.path.join(base_dir, *parts, "__init__.py"))
            else:
                possible_paths.append(os.path.join(base_dir, "__init__.py"))
        else:
            for root_candidate in (project_root, os.path.join(project_root, "src"), os.path.dirname(current_file)):
                possible_paths.append(os.path.join(root_candidate, *parts) + ".py")
                possible_paths.append(os.path.join(root_candidate, *parts, "__init__.py"))

        for path in dict.fromkeys(possible_paths):
            if os.path.isfile(path) and self._is_safe_path(path):
                return self._normalize_path(os.path.relpath(path, self.root_dir))
        return None

    def resolve_dart_path(self, current_file: str, import_str: str) -> Optional[str]:
        """
        Разрешает пути зависимостей Dart и Flutter с проверкой имени пакета в ``pubspec.yaml``.

        :param current_file: Абсолютный путь к ``.dart`` файлу.
        :type current_file: str
        :param import_str: Строка спецификатора импорта.
        :type import_str: str
        :return: Относительный нормализованный путь к файлу или ``None``.
        :rtype: Optional[str]
        """
        if not import_str or import_str.startswith(("package:flutter/", "dart:")):
            return None

        rel_to_root = self._normalize_path(os.path.relpath(current_file, self.root_dir))
        project_folder = rel_to_root.split("/")[0]
        project_root = os.path.join(self.root_dir, project_folder)

        if not import_str.startswith("package:"):
            target_path = os.path.abspath(os.path.join(os.path.dirname(current_file), import_str))
            if os.path.isfile(target_path) and self._is_safe_path(target_path):
                return self._normalize_path(os.path.relpath(target_path, self.root_dir))
        else:
            parts = import_str.replace("package:", "", 1).split("/")
            if len(parts) > 1:
                pkg_name = parts[0]
                expected_pkg = self._get_dart_package_name(project_root)
                # Если в pubspec.yaml указано имя пакета, игнорируем внешние package:-импорты
                if expected_pkg and pkg_name != expected_pkg:
                    return None
                test_path = os.path.join(project_root, "lib", *parts[1:])
                if os.path.isfile(test_path) and self._is_safe_path(test_path):
                    return self._normalize_path(os.path.relpath(test_path, self.root_dir))
        return None

    def _extract_py_imports_ast(self, filepath: str) -> List[str]:
        """
        Извлекает импорты Python с помощью встроенного модуля :mod:`ast`.

        Сохраняет уровень относительности (точки) из ``node.level`` и генерирует
        кандидатов для вложенных подмодулей из ``node.names``.

        :param filepath: Абсолютный путь к файлу Python.
        :type filepath: str
        :return: Дедуплицированный список импортированных спецификаторов.
        :rtype: List[str]
        """
        imports: List[str] = []
        try:
            with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                content = f.read()
            tree = ast.parse(content, filename=filepath)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imports.append(alias.name)
                elif isinstance(node, ast.ImportFrom):
                    prefix = "." * (node.level or 0)
                    base_mod = f"{prefix}{node.module}" if node.module else prefix
                    has_explicit_names = any(alias.name != "*" for alias in node.names)
                    if node.module or not has_explicit_names:
                        if base_mod:
                            imports.append(base_mod)
                    for alias in node.names:
                        if alias.name != "*":
                            sep = "." if (node.module or not prefix) else ""
                            imports.append(f"{base_mod}{sep}{alias.name}")
        except SyntaxError:
            return self._extract_imports_from_file_line(filepath, ".py")
        except OSError as e:
            logger.debug("Ошибка чтения файла при AST-анализе %s: %s", filepath, e)
        return list(dict.fromkeys(imports))

    def _extract_imports_from_file_line(self, filepath: str, ext: str) -> List[str]:
        """
        Выполняет построчный регулярный парсинг импортов для JS, TS, Dart и fallback для Python.

        Игнорирует однострочные комментарии и директивы ``part of`` в Dart.

        :param filepath: Абсолютный путь к файлу.
        :type filepath: str
        :param ext: Расширение файла (с точкой).
        :type ext: str
        :return: Список уникальных строк-спецификаторов импорта.
        :rtype: List[str]
        """
        imports: List[str] = []
        try:
            with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if len(line) > 1000:
                        continue
                    line = line.strip()
                    if not line or line.startswith(("//", "#", "/*", "*")):
                        continue

                    if ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"):
                        for m in re.finditer(
                            r"""(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:from|import)\s+['"]([^'"]+)['"]""",
                            line,
                        ):
                            imp = m.group(1) or m.group(2)
                            if imp:
                                imports.append(imp)

                    elif ext == ".py":
                        if line.startswith("from "):
                            m = re.match(r"^from\s+(\.*[\w\.]*)\s+import\s+([\w\.,\s\*]+)", line)
                            if m:
                                base_mod = m.group(1)
                                imported_parts = [
                                    part.strip().split(" as ")[0].strip()
                                    for part in m.group(2).split(",")
                                ]
                                has_explicit_names = any(p and p != "*" for p in imported_parts)
                                is_dots_only = bool(re.match(r"^\.+$", base_mod))
                                if base_mod and (not is_dots_only or not has_explicit_names):
                                    imports.append(base_mod)
                                for clean_name in imported_parts:
                                    if clean_name and clean_name != "*":
                                        sep = "." if not base_mod.endswith(".") else ""
                                        imports.append(f"{base_mod}{sep}{clean_name}")
                        elif line.startswith("import "):
                            m = re.match(r"^import\s+([\w\.,\s]+)", line)
                            if m:
                                for part in m.group(1).split(","):
                                    clean_part = part.strip().split(" as ")[0].strip()
                                    if clean_part:
                                        imports.append(clean_part)

                    elif ext == ".dart":
                        if not line.startswith("part of") and any(k in line for k in ("import", "part", "export")):
                            m = re.search(r"""(?:import|part|export)\s+['"]([^'"]+)['"]""", line)
                            if m:
                                imports.append(m.group(1))
        except OSError as e:
            logger.warning("Ошибка построчного парсинга %s: %s", filepath, e)
        return list(dict.fromkeys(imports))

    def scan(
        self,
        exclude_dirs_list: Optional[List[str]] = None,
        extensions_list: Optional[List[str]] = None,
        exclude_files_list: Optional[List[str]] = None,
        target_dirs: Optional[List[str]] = None,
    ) -> None:
        """
        Выполняет потокобезопасное инкрементальное mtime-сканирование выбранных директорий.

        Формирует граф в локальных переменных и атомарно обновляет состояние под блокировкой,
        пересчитывая циклические зависимости.

        :param exclude_dirs_list: Список директорий для исключения из обхода.
        :type exclude_dirs_list: Optional[List[str]]
        :param extensions_list: Список разрешенных расширений файлов.
        :type extensions_list: Optional[List[str]]
        :param exclude_files_list: Подстроки/суффиксы имен файлов для пропуска.
        :type exclude_files_list: Optional[List[str]]
        :param target_dirs: Список целевых каталогов проектов (относительно ``self.root_dir``).
        :type target_dirs: Optional[List[str]]
        """
        exclude_dirs = set(exclude_dirs_list) if exclude_dirs_list else {
            "node_modules", ".next", ".git", "venv", "env",
            "build", ".dart_tool", "__pycache__", "dist", ".gradle", "ios", "android", "l10n",
        }
        allowed_extensions = set(extensions_list) if extensions_list else {
            ".js", ".jsx", ".ts", ".tsx", ".py", ".dart",
        }
        exclude_files = (
            [f.strip() for f in exclude_files_list if f.strip()]
            if exclude_files_list else ["freezed.dart", ".g.dart"]
        )

        scan_roots: List[str] = []
        if target_dirs:
            clean_targets = list(dict.fromkeys(d.strip() for d in target_dirs if d and d.strip()))
            for td in clean_targets:
                target_path = os.path.abspath(os.path.join(self.root_dir, td))
                if self._is_safe_path(target_path) and os.path.isdir(target_path):
                    scan_roots.append(target_path)
                else:
                    logger.warning("Пропущена небезопасная или отсутствующая директория: %s", td)

        if not scan_roots:
            scan_roots = [self.root_dir]

        with self._lock:
            self._dart_package_names.clear()
            self.cache.setdefault("files", {})
            new_nodes: Dict[str, Dict[str, Any]] = {}
            new_edges: List[Dict[str, str]] = []

            # Шаг 1: Обход файловой системы и сбор метаданных узлов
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
                        if not self._is_safe_path(full_path):
                            continue

                        rel_path = self._normalize_path(os.path.relpath(full_path, self.root_dir))

                        try:
                            mtime = os.path.getmtime(full_path)
                        except OSError:
                            mtime = 0.0

                        cached = self.cache["files"].get(rel_path)
                        if cached and cached.get("mtime") == mtime:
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

                        if ext == ".py":
                            raw_imports = self._extract_py_imports_ast(full_path)
                        else:
                            raw_imports = self._extract_imports_from_file_line(full_path, ext)

                        node_data = {
                            "id": rel_path,
                            "label": file,
                            "group": self.get_group(full_path),
                            "path": full_path,
                            "ext": ext,
                            "lines": lines_count,
                            "raw_imports": raw_imports,
                        }

                        new_nodes[rel_path] = node_data
                        self.cache["files"][rel_path] = {
                            "mtime": mtime,
                            "lines": lines_count,
                            "group": node_data["group"],
                            "raw_imports": raw_imports,
                        }

            # Очистка кэша от удаленных файлов при полном сканировании корня
            if scan_roots == [self.root_dir]:
                stale_keys = set(self.cache["files"].keys()) - set(new_nodes.keys())
                for k in stale_keys:
                    del self.cache["files"][k]

            self._save_cache()

            # Шаг 2: Разрешение импортов в ориентированные рёбра с дедупликацией
            seen_edges: Set[Tuple[str, str]] = set()
            for rel_path, info in new_nodes.items():
                resolved_targets: List[str] = []
                for imp in info["raw_imports"]:
                    resolved = None
                    if info["ext"] in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"):
                        resolved = self.resolve_js_path(info["path"], imp)
                    elif info["ext"] == ".py":
                        resolved = self.resolve_py_path(info["path"], imp)
                    elif info["ext"] == ".dart":
                        resolved = self.resolve_dart_path(info["path"], imp)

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
            self.circular_edges = self.find_circular_dependencies()

    def find_circular_dependencies(self) -> List[Dict[str, str]]:
        """
        Выполняет итеративный поиск в глубину (DFS) для обнаружения циклов в графе.

        Использование явного стека вместо рекурсии защищает от ``RecursionError``
        на больших кодовых базах, а словарь индексов пути обеспечивает $O(1)$ проверку цикла.

        :return: Отсортированный список рёбер ``{"from": u, "to": v}``, входящих в циклы.
        :rtype: List[Dict[str, str]]
        """
        with self._lock:
            adj: Dict[str, List[str]] = {node: [] for node in self.nodes}
            for edge in self.edges:
                if edge["from"] in adj:
                    adj[edge["from"]].append(edge["to"])

            circular_edges: Set[Tuple[str, str]] = set()
            visited: Set[str] = set()

            for start_node in self.nodes:
                if start_node in visited:
                    continue

                path: List[str] = [start_node]
                stack_index: Dict[str, int] = {start_node: 0}
                visited.add(start_node)
                stack: List[Tuple[str, Any]] = [(start_node, iter(adj.get(start_node, [])))]

                while stack:
                    _, neighbors_iter = stack[-1]
                    try:
                        neighbor = next(neighbors_iter)
                        if neighbor in stack_index:
                            idx = stack_index[neighbor]
                            cycle_nodes = path[idx:]
                            for i in range(len(cycle_nodes)):
                                u = cycle_nodes[i]
                                v = cycle_nodes[(i + 1) % len(cycle_nodes)]
                                circular_edges.add((u, v))
                        elif neighbor not in visited:
                            visited.add(neighbor)
                            stack_index[neighbor] = len(path)
                            path.append(neighbor)
                            stack.append((neighbor, iter(adj.get(neighbor, []))))
                    except StopIteration:
                        stack.pop()
                        popped = path.pop()
                        stack_index.pop(popped, None)

            return [{"from": u, "to": v} for u, v in sorted(circular_edges)]

    def get_all_related_nodes(self, start_node: str) -> Set[str]:
        """
        Возвращает полное множество транзитивно связанных узлов (Upstream + Downstream) за $O(V + E)$.

        :param start_node: Относительный путь стартового узла (``rel_path``).
        :type start_node: str
        :return: Множество идентификаторов связанных файлов.
        :rtype: Set[str]
        """
        with self._lock:
            if start_node not in self.nodes:
                return set()

            forward_adj: Dict[str, List[str]] = {n: [] for n in self.nodes}
            backward_adj: Dict[str, List[str]] = {n: [] for n in self.nodes}
            for edge in self.edges:
                u, v = edge["from"], edge["to"]
                if u in forward_adj and v in forward_adj:
                    forward_adj[u].append(v)
                    backward_adj[v].append(u)

            def bfs(adj_map: Dict[str, List[str]]) -> Set[str]:
                visited: Set[str] = {start_node}
                queue: deque[str] = deque([start_node])
                while queue:
                    curr = queue.popleft()
                    for nxt in adj_map.get(curr, []):
                        if nxt not in visited:
                            visited.add(nxt)
                            queue.append(nxt)
                return visited

            return bfs(forward_adj) | bfs(backward_adj)

    def get_snapshot(self) -> Dict[str, Any]:
        """
        Возвращает атомарный потокобезопасный снимок графа для отдачи в REST API.
        Исключает абсолютный путь хост-системы ``path`` из сериализуемых узлов.

        :return: Словарь с копиями списков ``nodes``, ``edges`` и ``circular_edges``.
        :rtype: Dict[str, Any]
        """
        with self._lock:
            safe_nodes = [
                {k: v for k, v in node.items() if k != "path"}
                for node in self.nodes.values()
            ]
            return {
                "nodes": safe_nodes,
                "edges": list(self.edges),
                "circular_edges": list(self.circular_edges),
            }

    def get_nodes_map_copy(self) -> Dict[str, Dict[str, Any]]:
        """
        Возвращает потокобезопасную поверхностную копию словаря узлов.

        :return: Копия словаря ``self.nodes``.
        :rtype: Dict[str, Dict[str, Any]]
        """
        with self._lock:
            return dict(self.nodes)