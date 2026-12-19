"""
Модуль синтаксического извлечения сырых спецификаторов импорта из исходных файлов.

Особенности:
- Удаляет комментарии с учётом строковых литералов (не ломает ``https://``).
- Точные регулярные выражения для ESM/CommonJS (не путает ``export const X = "..."`` с импортом).
- Полный AST-анализ для Python без ложных рёбер на ``__init__.py`` при ``from . import foo``.
- Фильтрация ``part of`` для Dart.
"""

from __future__ import annotations

import ast
import logging
import re
from typing import List

logger = logging.getLogger(__name__)

#: Токенизатор для удаления комментариев без повреждения строковых литералов
_COMMENT_OR_STRING_RE = re.compile(
    r"""
    (?P<string>'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`)
    | (?P<line_comment>//[^\r\n]*)
    | (?P<block_comment>/\*[\s\S]*?\*/)
    """,
    re.VERBOSE,
)

#: Статический import ... from '...' (однострочный и многострочный; не пересекает ';')
_JS_STATIC_IMPORT_FROM_RE = re.compile(
    r"""\bimport\s+(?:type\s+)?[\w*{}\s,$]+?\s+from\s+['"]([^'"\r\n]+)['"]""",
    re.DOTALL,
)
#: Side-effect import '...'
_JS_SIDE_EFFECT_IMPORT_RE = re.compile(
    r"""\bimport\s+['"]([^'"\r\n]+)['"]"""
)
#: Реэкспорт: export { ... } from '...' / export * [as ns] from '...'
_JS_EXPORT_FROM_RE = re.compile(
    r"""\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+['"]([^'"\r\n]+)['"]""",
    re.DOTALL,
)
#: Динамический import('...') и CommonJS require('...')
_JS_DYNAMIC_OR_REQUIRE_RE = re.compile(
    r"""\b(?:require|import)\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)"""
)

#: Директивы Dart (исключая 'part of')
_DART_IMPORT_RE = re.compile(
    r"""^\s*(?!part\s+of\b)(?:import|part|export)\s+['"]([^'"]+)['"]""",
    re.MULTILINE,
)


def _strip_comments_preserve_strings(code: str) -> str:
    """Удаляет однострочные и блочные комментарии, не трогая содержимое строк."""
    return _COMMENT_OR_STRING_RE.sub(
        lambda m: m.group("string") if m.group("string") else " ",
        code,
    )


def extract_file_imports(filepath: str, ext: str) -> List[str]:
    """Диспетчер извлечения импортов на основе расширения файла."""
    if ext == ".py":
        return extract_py_imports_ast(filepath)
    if ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"):
        return extract_js_imports_fulltext(filepath)
    if ext == ".dart":
        return extract_dart_imports_fulltext(filepath)
    return []


def extract_js_imports_fulltext(filepath: str) -> List[str]:
    """Извлекает реальные импорты и реэкспорты из JS/TS файлов без ложных совпадений."""
    imports: List[str] = []
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()

        clean = _strip_comments_preserve_strings(content)

        for pattern in (
            _JS_STATIC_IMPORT_FROM_RE,
            _JS_SIDE_EFFECT_IMPORT_RE,
            _JS_EXPORT_FROM_RE,
            _JS_DYNAMIC_OR_REQUIRE_RE,
        ):
            for match in pattern.finditer(clean):
                spec = match.group(1).strip()
                if spec:
                    imports.append(spec)
    except OSError as e:
        logger.warning("Ошибка чтения JS/TS файла %s: %s", filepath, e)

    return list(dict.fromkeys(imports))


def extract_dart_imports_fulltext(filepath: str) -> List[str]:
    """Извлекает директивы ``import``, ``export`` и ``part`` из файлов Dart."""
    imports: List[str] = []
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
            content = f.read()
        clean = _strip_comments_preserve_strings(content)
        for match in _DART_IMPORT_RE.finditer(clean):
            spec = match.group(1).strip()
            if spec:
                imports.append(spec)
    except OSError as e:
        logger.warning("Ошибка чтения Dart файла %s: %s", filepath, e)
    return list(dict.fromkeys(imports))


def extract_py_imports_ast(filepath: str) -> List[str]:
    """Извлекает импорты Python через :mod:`ast` без ложного ``__init__.py`` для ``from . import foo``."""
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
        return _extract_py_fallback(filepath)
    except OSError as e:
        logger.debug("Ошибка чтения файла при AST-анализе %s: %s", filepath, e)
    return list(dict.fromkeys(imports))


def _extract_py_fallback(filepath: str) -> List[str]:
    """Резервный регулярный парсер для Python-файлов с синтаксическими ошибками."""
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
    except OSError:
        pass
    return list(dict.fromkeys(imports))