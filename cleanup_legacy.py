#!/usr/bin/env python3
"""
Скрипт безопасной очистки старых, перекрытых и дублирующихся файлов CodeMap.

Запуск:
    python cleanup_legacy.py                    # предпросмотр (ничего не трогает)
    python cleanup_legacy.py --apply --backup   # перенести в .legacy_backup/
    python cleanup_legacy.py --apply            # удалить файлы
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
from pathlib import Path

LEGACY_FILES: list[tuple[str, str]] = [
    # Мёртвый/перекрытый бэкенд
    ("app/parser.py", "перекрыт пакетом app/parser/ (Python его не загружает)"),
    ("app/fs_browser.py", "дубликат app/inspector.py (main.py его не импортирует)"),
    # Старый фронтенд Vis.js (index.html грузит только app.js)
    ("app/static/js/network.js", "legacy @deprecated с битыми строками KaTeX"),
    ("app/static/js/main.js", "старая точка входа Vis.js"),
    ("app/static/js/graphRenderer.js", "старый рендер Vis.js"),
    ("app/static/js/exportService.js", "старая корзина Vis.js"),
    ("app/static/js/ui.js", "старый UI Vis.js"),
    ("app/static/js/constants.js", "палитра только для Vis.js"),
    # Дубликаты/неподключённые модули новой версии
    ("app/static/js/bundle-engine.js", "не подключён в UI, конфликтует с inspector-controller.js"),
    ("app/static/js/context-formatter.js", "не подключён в UI, тянет bundle-engine.js"),
    ("app/static/js/inspector-metrics-view.js", "дубликат updateMetricsView из inspector-controller.js"),
    # Тесты удалённых/фейковых модулей
    ("tests/frontend.test.js", "Vitest-тесты старого Vis.js (constants/exportService/ui)"),
    ("app/static/js/test/bundle-isolation.test.js", "тестирует копию ReferenceSmartBundle вместо реального кода"),
]

# Безопасные расширения для проверки живых ссылок
SCAN_EXTS = {".py", ".js", ".mjs", ".ts", ".html"}
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".legacy_backup", "dist", "build"}


def find_remaining_references(root: Path, legacy_rel_set: set[str]) -> list[str]:
    """Ищет упоминания удаляемых файлов в оставшемся коде (по имени файла)."""
    warnings: list[str] = []
    target_names = {
        Path(rel).name: rel
        for rel in legacy_rel_set
        if rel != "app/parser.py"  # 'parser' используется как имя пакета app/parser/
    }

    pattern = re.compile(
        r"""(?:from|import|src\s*=)\s*[^;\n]*?("""
        + "|".join(re.escape(name) for name in target_names)
        + r""")""",
        re.IGNORECASE,
    )

    for path in root.rglob("*"):
        if not path.is_file() or path.suffix not in SCAN_EXTS:
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        rel = path.relative_to(root).as_posix()
        if rel in legacy_rel_set or rel == "cleanup_legacy.py":
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for lineno, line in enumerate(text.splitlines(), start=1):
            if pattern.search(line):
                warnings.append(f"  [!] {rel}:{lineno} -> {line.strip()}")
    return warnings


def main() -> int:
    parser = argparse.ArgumentParser(description="Очистка legacy/дублирующихся файлов CodeMap")
    parser.add_argument("--apply", action="store_true", help="Выполнить удаление/перенос (по умолчанию dry-run)")
    parser.add_argument("--backup", action="store_true", help="Переместить файлы в .legacy_backup/ вместо удаления")
    parser.add_argument("--root", default=".", help="Корень репозитория (по умолчанию текущая папка)")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    legacy_rel_set = {rel for rel, _ in LEGACY_FILES}

    existing = [(rel, reason, root / rel) for rel, reason in LEGACY_FILES if (root / rel).is_file()]
    missing = [rel for rel, _ in LEGACY_FILES if not (root / rel).is_file()]

    print(f"Корень проекта: {root}")
    print(f"Найдено к очистке: {len(existing)} файл(ов)\n")

    for rel, reason, _ in existing:
        print(f"  - {rel:<46} ({reason})")

    if missing:
        print(f"\nУже отсутствуют ({len(missing)}):")
        for rel in missing:
            print(f"  · {rel}")

    if not existing:
        print("\nНечего удалять — проект уже чист.")
        return 0

    refs = find_remaining_references(root, legacy_rel_set)
    if refs:
        print("\n⚠️  Найдены ссылки на удаляемые файлы в оставшемся коде:")
        for w in refs:
            print(w)
        print("Проверь эти строки вручную перед удалением.")
        if args.apply:
            print("Остановлено для безопасности.")
            return 1

    if not args.apply:
        print("\nЭто предпросмотр (dry-run). Чтобы выполнить очистку:")
        print("  python cleanup_legacy.py --apply --backup   # безопасно в .legacy_backup/")
        print("  python cleanup_legacy.py --apply            # удалить без бэкапа")
        return 0

    backup_dir = root / ".legacy_backup"
    for rel, _, full_path in existing:
        if args.backup:
            dst = backup_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(full_path), str(dst))
            print(f"  [MOVED] {rel} -> .legacy_backup/{rel}")
        else:
            full_path.unlink()
            print(f"  [DEL]   {rel}")

    # Удалить пустую папку кэша старого parser.py, если осталась
    pycache = root / "app" / "__pycache__"
    if pycache.is_dir():
        for pyc in pycache.glob("parser.*.pyc"):
            pyc.unlink()
            print(f"  [DEL]   {pyc.relative_to(root).as_posix()}")

    print("\nГотово! Оставлена только актуальная архитектура (app/parser/* + app/static/js/app.js).")
    return 0


if __name__ == "__main__":
    sys.exit(main())