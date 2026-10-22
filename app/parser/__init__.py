"""
Пакет статического анализа межфайловых зависимостей исходного кода.

Экспортирует главный класс-оркестратор :class:`CodeDependencyParser` для сохранения
полной обратной совместимости с точкой входа ``main.py``.
"""

from __future__ import annotations

from .core import CodeDependencyParser

__all__ = ["CodeDependencyParser"]