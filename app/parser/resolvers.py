"""
Модуль разрешения строковых спецификаторов импорта в физические файлы проекта.

Отвечает за нормализацию путей, защиту от выхода за пределы песочницы (Path Traversal),
классификацию архитектурных слоев и разрешение путей для JS/TS, Python и Dart.
"""

from __future__ import annotations

import os
import re
from typing import Dict, List, Optional


class PathResolver:
    """
    Резолвер путей импортов и классификатор архитектурных групп внутри ``root_dir``.

    :ivar root_dir: Абсолютный путь к корневой директории всех проектов.
    :vartype root_dir: str
    """

    def __init__(self, root_dir: str) -> None:
        """
        Инициализирует резолвер путей.

        :param root_dir: Корневая директория проектов.
        :type root_dir: str
        """
        self.root_dir: str = os.path.abspath(root_dir)
        self._dart_package_names: Dict[str, Optional[str]] = {}

    def clear_state(self) -> None:
        """
        Очищает внутренний кэш имен пакетов ``pubspec.yaml`` перед новым сканированием.
        """
        self._dart_package_names.clear()

    @staticmethod
    def normalize_path(path_str: str) -> str:
        """
        Приводит разделители пути к единому POSIX-формату ``/``.

        :param path_str: Исходная строка пути.
        :type path_str: str
        :return: Нормализованный путь.
        :rtype: str
        """
        return path_str.replace("\\", "/")

    def is_safe_path(self, target_path: str) -> bool:
        """
        Проверяет, что реальный путь файла находится строго внутри ``self.root_dir``.

        :param target_path: Проверяемый путь.
        :type target_path: str
        :return: ``True``, если путь безопасен, иначе ``False``.
        :rtype: bool
        """
        try:
            real_root = os.path.realpath(self.root_dir)
            real_target = os.path.realpath(target_path)
            return os.path.commonpath([real_root, real_target]) == real_root
        except ValueError:
            return False

    def get_group(self, filepath: str) -> str:
        """
        Определяет архитектурный слой (группу) файла на основе первого маркера в пути.

        :param filepath: Абсолютный путь к файлу.
        :type filepath: str
        :return: Идентификатор слоя (например, ``project/screens/home``) или имя проекта.
        :rtype: str
        """
        if not self.is_safe_path(filepath):
            return "root"

        rel_path = self.normalize_path(os.path.relpath(filepath, self.root_dir))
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

    def resolve_import(self, current_file: str, ext: str, import_spec: str) -> Optional[str]:
        """
        Универсальная точка входа для разрешения импорта в зависимости от типа файла.

        :param current_file: Абсолютный путь к файлу, содержащему импорт.
        :type current_file: str
        :param ext: Расширение файла (с точкой).
        :type ext: str
        :param import_spec: Строка спецификатора импорта.
        :type import_spec: str
        :return: Относительный нормализованный путь к целевому файлу или ``None``.
        :rtype: Optional[str]
        """
        if ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"):
            return self.resolve_js_path(current_file, import_spec)
        if ext == ".py":
            return self.resolve_py_path(current_file, import_spec)
        if ext == ".dart":
            return self.resolve_dart_path(current_file, import_spec)
        return None
    
    def resolve_js_path(self, current_file: str, import_str: str) -> Optional[str]:
        """
        Разрешает пути JavaScript/TypeScript импортов.

        Поддерживает:
        - Относительные пути (``./state.js``, ``../data.js``).
        - Алиасы ``@/`` и ``~/`` (в ``src/``, ``app/`` и корне проекта).
        - Веб-пути статики (``/static/js/...``, ``static/js/...``).

        :param current_file: Абсолютный путь к исходному файлу.
        :type current_file: str
        :param import_str: Строка спецификатора импорта.
        :type import_str: str
        :return: Относительный нормализованный путь к целевому файлу или ``None``.
        :rtype: Optional[str]
        """
        if not import_str:
            return None

        # Отбрасываем query-параметры кэш-бастинга (например, './state.js?v=1.2')
        clean_import = import_str.split("?")[0].split("#")[0].strip()
        if not clean_import:
            return None

        rel_to_root = self.normalize_path(os.path.relpath(current_file, self.root_dir))
        project_folder = rel_to_root.split("/")[0]
        project_root = os.path.join(self.root_dir, project_folder)

        candidates_base: List[str] = []
        if clean_import.startswith(("@/", "~/")):
            sub_path = clean_import[2:]
            candidates_base.extend([
                os.path.join(project_root, "src", sub_path),
                os.path.join(project_root, "app", sub_path),
                os.path.join(project_root, sub_path),
            ])
        elif clean_import.startswith("."):
            candidates_base.append(
                os.path.abspath(os.path.join(os.path.dirname(current_file), clean_import))
            )
        elif clean_import.startswith("/"):
            sub_path = clean_import.lstrip("/")
            candidates_base.extend([
                os.path.join(project_root, sub_path),
                os.path.join(project_root, "app", sub_path),
                os.path.join(self.root_dir, sub_path),
            ])
        else:
            # Проверка локального модуля в той же папке или от корня проекта
            candidates_base.extend([
                os.path.join(os.path.dirname(current_file), clean_import),
                os.path.join(project_root, clean_import),
                os.path.join(project_root, "src", clean_import),
            ])

        extensions = (
            "", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts",
            "/index.ts", "/index.tsx", "/index.js", "/index.jsx",
        )

        for base_search in candidates_base:
            stripped_base = re.sub(r"\.(js|jsx|mjs|cjs)$", "", base_search)
            for candidate in dict.fromkeys((base_search, stripped_base)):
                for ext in extensions:
                    test_path = os.path.abspath(candidate + ext)
                    if os.path.isfile(test_path) and self.is_safe_path(test_path):
                        return self.normalize_path(os.path.relpath(test_path, self.root_dir))
        return None

    def resolve_py_path(self, current_file: str, import_spec: str) -> Optional[str]:
        """
        Сопоставляет импорты Python (абсолютные и относительные) с модулями на диске.

        :param current_file: Абсолютный путь к исходному файлу Python.
        :type current_file: str
        :param import_spec: Строка импорта.
        :type import_spec: str
        :return: Относительный нормализованный путь к модулю или пакету.
        :rtype: Optional[str]
        """
        if not import_spec:
            return None

        rel_to_root = self.normalize_path(os.path.relpath(current_file, self.root_dir))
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
            if os.path.isfile(path) and self.is_safe_path(path):
                return self.normalize_path(os.path.relpath(path, self.root_dir))
        return None

    def _get_dart_package_name(self, project_root: str) -> Optional[str]:
        """
        Читает и кэширует имя Dart-проекта из ``pubspec.yaml``.

        :param project_root: Абсолютный путь к корню проекта.
        :type project_root: str
        :return: Имя пакета или ``None``.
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

    def resolve_dart_path(self, current_file: str, import_str: str) -> Optional[str]:
        """
        Разрешает пути зависимостей Dart/Flutter с фильтрацией внешних пакетов и чанков l10n.

        :param current_file: Абсолютный путь к ``.dart`` файлу.
        :type current_file: str
        :param import_str: Строка спецификатора импорта.
        :type import_str: str
        :return: Относительный нормализованный путь к файлу или ``None``.
        :rtype: Optional[str]
        """
        if not import_str or import_str.startswith(("package:flutter/", "dart:")):
            return None

        rel_to_root = self.normalize_path(os.path.relpath(current_file, self.root_dir))
        project_folder = rel_to_root.split("/")[0]
        project_root = os.path.join(self.root_dir, project_folder)

        if not import_str.startswith("package:"):
            target_path = os.path.abspath(os.path.join(os.path.dirname(current_file), import_str))
            if os.path.isfile(target_path) and self.is_safe_path(target_path):
                return self.normalize_path(os.path.relpath(target_path, self.root_dir))
        else:
            parts = import_str.replace("package:", "", 1).split("/")
            if len(parts) > 1:
                pkg_name = parts[0]
                expected_pkg = self._get_dart_package_name(project_root)
                if expected_pkg and pkg_name != expected_pkg:
                    return None
                test_path = os.path.join(project_root, "lib", *parts[1:])
                if os.path.isfile(test_path) and self.is_safe_path(test_path):
                    return self.normalize_path(os.path.relpath(test_path, self.root_dir))
        return None