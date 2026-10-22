"""
Модуль синтаксического извлечения сырых спецификаторов импорта из исходных файлов.

Поддерживает:
- Однострочные и многострочные ES-модули (``import { ... } from '...'``).
- Динамические ``import(...)`` и CommonJS ``require(...)``.
- Подключение скриптов в шаблонах и тестах.
- Полный AST-анализ для Python и фильтрацию ``part of`` для Dart.
"""

from __future__ import annotations

import ast
import logging
import re
from typing import List

logger = logging.getLogger(__name__)

#: Регулярное выражение для удаления блочных и строчных комментариев в JS/TS/Dart
_COMMENT_CLEAN_RE = re.compile(r"//.*?$|/\*[\s\S]*?\*/", re.MULTILINE)

#: Регулярное выражение для всех видов импортов/экспортов в JS/TS (включая многострочные)
_JS_IMPORT_RE = re.compile(
    r"""
    (?:
        (?:import|export)\s+(?:[\s\S]*?\s+from\s+)? |
        (?:require|import)\s*\(\s*
    )
    ['"]([^'"\r\n]+)['"]
    """,
    re.VERBOSE,
)

#: Регулярное выражение для директив Dart (исключая 'part of')
_DART_IMPORT_RE = re.compile(
    r"""^\s*(?!part\s+of\b)(?:import|part|export)\s+['"]([^'"]+)['"]""",
    re.MULTILINE,
)


def extract_file_imports(filepath: str, ext: str) -> List[str]:
    """
    Диспетчер извлечения импортов на основе расширения файла.

    :param filepath: Абсолютный путь к анализируемому файлу.
    :type filepath: str
    :param ext: Расширение файла с точкой (например, ``.py``, ``.js``, ``.dart``).
    :type ext: str
    :return: Дедуплицированный список строковых спецификаторов импорта.
    :rtype: List[str]
    """
    if ext == ".py":
        return extract_py_imports_ast(filepath)
    if ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"):
        return extract_js_imports_fulltext(filepath)
    if ext == ".dart":
        return extract_dart_imports_fulltext(filepath)
    return []


def extract_js_imports_fulltext(filepath: str) -> List[str]:
    """
    Извлекает все однострочные и многострочные импорты из файлов JavaScript/TypeScript.

    Очищает комментарии перед поиском, чтобы закомментированные ``// import ...``
    не создавали ложных связей, и корректно обрабатывает переносы строк внутри ``import { ... } from``.

    :param filepath: Абсолютный путь к JS/TS файлу.
    :type filepath: str
    :return: Список уникальных путей импорта.
    :rtype: List[str]
    """
    imports: List[str] = []
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()

        clean_content = _COMMENT_CLEAN_RE.sub("", content)
        for match in _JS_IMPORT_RE.finditer(clean_content):
            spec = match.group(1).strip()
            if spec:
                imports.append(spec)

        # Дополнительно проверяем ссылки на соседние .js файлы в тестах (например, readFileSync / script src)
        for match in re.finditer(r"""['"]((?:\.{1,2}/|/static/js/)[^'"]+\.(?:js|ts|mjs))['"]""", clean_content):
            spec = match.group(1).strip()
            if spec:
                imports.append(spec)

    except OSError as e:
        logger.warning("Ошибка чтения JS/TS файла %s: %s", filepath, e)

    return list(dict.fromkeys(imports))


def extract_dart_imports_fulltext(filepath: str) -> List[str]:
    """
    Извлекает директивы ``import``, ``export`` и ``part`` из файлов Dart (игнорируя ``part of``).

    :param filepath: Абсолютный путь к файлу ``.dart``.
    :type filepath: str
    :return: Список уникальных спецификаторов импорта.
    :rtype: List[str]
    """
    imports: List[str] = []
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()
        clean_content = _COMMENT_CLEAN_RE.sub("", content)
        for match in _DART_IMPORT_RE.finditer(clean_content):
            spec = match.group(1).strip()
            if spec:
                imports.append(spec)
    except OSError as e:
        logger.warning("Ошибка чтения Dart файла %s: %s", filepath, e)
    return list(dict.fromkeys(imports))


def extract_py_imports_ast(filepath: str) -> List[str]:
    """
    Извлекает импорты Python с использованием встроенного модуля :mod:`ast`.

    :param filepath: Абсолютный путь к файлу Python.
    :type filepath: str
    :return: Список уникальных спецификаторов импорта.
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
                if base_mod:
                    imports.append(base_mod)
                for alias in node.names:
                    if alias.name != "*":
                        sep = "." if (node.module or not prefix) else ""
                        imports.append(f"{base_mod}{sep}{alias.name}")
    except SyntaxError:
        return _extract_py_fallback(filepath)
    except OSError as e:
        logger.debug("Ошибка чтения файла при AST-анализе %s: %s", filepath, e)
    return list(dict.fromkeys(imports))


def _extract_py_fallback(filepath: str) -> List[str]:
    """
    Резервный регулярный парсер для файлов Python с синтаксическими ошибками.

    :param filepath: Абсолютный путь к файлу Python.
    :type filepath: str
    :return: Список найденных импортов.
    :rtype: List[str]
    """
    imports: List[str] = []
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("from "):
                    m = re.match(r"^from\s+(\.*[\w\.]*)\s+import\s+([\w\.,\s\*]+)", line)
                    if m:
                        base_mod = m.group(1)
                        if base_mod:
                            imports.append(base_mod)
                        for part in m.group(2).split(","):
                            clean_name = part.strip().split(" as ")[0].strip()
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
    except OSError:
        pass
    return list(dict.fromkeys(imports))