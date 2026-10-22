"""
Модуль модульного и интеграционного тестирования пакета ``parser``.

Автоматически определяет расположение серверного кода (в корне репозитория или в подпапке ``app/``)
и проверяет:
1. Корректность связывания JS/TS, Python и Dart проектов (отсутствие ложных ``orphan``).
2. Строгую изоляцию Бандла (защиту от попадания всех файлов проекта в бандл).
3. Принудительное пересканирование проекта со сбросом кэша (``force_rebuild=True``).
4. Безопасность путей (защиту от Path Traversal).
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

# Автоматическое добавление корня проекта и папки 'app/' в sys.path
PROJECT_ROOT = Path(__file__).resolve().parent.parent
APP_DIR = PROJECT_ROOT / "app"

for candidate_dir in (APP_DIR, PROJECT_ROOT):
    if candidate_dir.is_dir() and str(candidate_dir) not in sys.path:
        sys.path.insert(0, str(candidate_dir))

from parser import CodeDependencyParser  # noqa: E402


class TestCodeDependencyParserAndBundle(unittest.TestCase):
    """
    Набор тестов для верификации парсера зависимостей и алгоритма формирования Бандла.
    """

    def setUp(self) -> None:
        """
        Создает изолированную временную директорию с тестовыми проектами перед каждым тестом.
        """
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root_path = Path(self.temp_dir.name)
        self.cache_file = self.root_path / "cache.json"

    def tearDown(self) -> None:
        """
        Удаляет временную директорию после завершения теста.
        """
        self.temp_dir.cleanup()

    def _write_file(self, rel_path: str, content: str) -> Path:
        """
        Вспомогательный метод создания файла с заданным содержимым внутри песочницы.

        :param rel_path: Относительный путь к создаваемому файлу.
        :type rel_path: str
        :param content: Текстовое содержимое файла.
        :type content: str
        :return: Объект :class:`pathlib.Path` созданного файла.
        :rtype: Path
        """
        full_path = self.root_path / rel_path
        full_path.parent.mkdir(parents=True, exist_ok=True)
        full_path.write_text(content, encoding="utf-8")
        return full_path

    def test_js_project_links_single_and_multiline_imports(self) -> None:
        """
        Проверяет, что JS-проект корректно связывает однострочные и многострочные ES-импорты
        и не оставляет файлы в статусе ``orphan``.
        """
        self._write_file("my_app/js/state.js", "export const appState = { allNodes: [] };\n")
        self._write_file("my_app/js/ui.js", "import { appState } from './state.js';\nexport function render() {}\n")
        self._write_file(
            "my_app/js/main.js",
            "import {\n  render\n} from './ui.js';\nimport { appState } from './state.js';\n",
        )

        parser = CodeDependencyParser(root_dir=str(self.root_path), cache_file=str(self.cache_file))
        parser.scan()

        self.assertEqual(len(parser.nodes), 3, "Должны быть найдены все 3 JS-файла")
        edge_pairs = {(e["from"], e["to"]) for e in parser.edges}

        self.assertIn(("my_app/js/ui.js", "my_app/js/state.js"), edge_pairs)
        self.assertIn(("my_app/js/main.js", "my_app/js/ui.js"), edge_pairs)
        self.assertIn(("my_app/js/main.js", "my_app/js/state.js"), edge_pairs)

    def test_bundle_does_not_include_all_project_files_via_shared_state(self) -> None:
        """
        Проверяет, что выбор одного контроллера (импортирующего ``state.js``) НЕ затягивает
        в Бандл все остальные контроллеры проекта, которые тоже импортируют ``state.js``.
        """
        self._write_file("app/js/state.js", "export const appState = {};\n")
        self._write_file("app/js/utils.js", "export const noop = () => {};\n")
        self._write_file(
            "app/js/search-controller.js",
            "import { appState } from './state.js';\nimport { noop } from './utils.js';\n",
        )
        for i in range(10):
            self._write_file(
                f"app/js/other-controller-{i}.js",
                "import { appState } from './state.js';\n",
            )

        parser = CodeDependencyParser(root_dir=str(self.root_path), cache_file=str(self.cache_file))
        parser.scan()

        if hasattr(parser, "get_smart_bundle"):
            bundle = parser.get_smart_bundle("app/js/search-controller.js", max_depth=4)
            self.assertEqual(
                set(bundle),
                {"app/js/search-controller.js", "app/js/state.js", "app/js/utils.js"},
                "В бандл должны попасть только выбранный файл и его исходящие зависимости!",
            )
            self.assertEqual(len(bundle), 3, "В бандл попали лишние файлы проекта!")
        else:
            # Демонстрация бага старого метода get_all_related_nodes (если пакет parser еще не обновлен)
            related = parser.get_all_related_nodes("app/js/state.js")
            self.fail(
                f"Метод get_smart_bundle не найден в CodeDependencyParser! "
                f"Старый метод get_all_related_nodes захватывает {len(related)} из {len(parser.nodes)} файлов."
            )

    def test_bundle_stops_at_router_hub_in_dart_project(self) -> None:
        """
        Проверяет, что во Flutter-проекте экран, импортирующий ``app_routes.dart``,
        не затягивает через ``router_config.dart`` все остальные экраны приложения.
        """
        self._write_file("ciderly/pubspec.yaml", "name: ciderly\n")
        self._write_file(
            "ciderly/lib/screens/success_screen.dart",
            "import 'package:ciderly/routes/app_routes.dart';\nimport '../widgets/btn.dart';\n",
        )
        self._write_file("ciderly/lib/widgets/btn.dart", "// widget\n")
        self._write_file(
            "ciderly/lib/routes/app_routes.dart",
            "import 'package:ciderly/config/router_config.dart';\n",
        )
        self._write_file(
            "ciderly/lib/config/router_config.dart",
            "import 'package:ciderly/screens/admin_screen.dart';\n"
            "import 'package:ciderly/screens/profile_screen.dart';\n",
        )
        self._write_file("ciderly/lib/screens/admin_screen.dart", "// admin\n")
        self._write_file("ciderly/lib/screens/profile_screen.dart", "// profile\n")

        parser = CodeDependencyParser(root_dir=str(self.root_path), cache_file=str(self.cache_file))
        parser.scan()

        if hasattr(parser, "get_smart_bundle"):
            bundle = parser.get_smart_bundle("ciderly/lib/screens/success_screen.dart", max_depth=5)
            self.assertIn("ciderly/lib/screens/success_screen.dart", bundle)
            self.assertIn("ciderly/lib/widgets/btn.dart", bundle)
            self.assertIn("ciderly/lib/routes/app_routes.dart", bundle)
            self.assertNotIn(
                "ciderly/lib/screens/admin_screen.dart",
                bundle,
                "Чужой экран admin_screen.dart просочился в бандл через роутер!",
            )

    def test_force_rebuild_rescan_clears_stale_cache(self) -> None:
        """
        Проверяет работу кнопки «Пересканировать проект» (``force_rebuild=True``).
        """
        self._write_file("proj/a.py", "import b\n")
        self._write_file("proj/b.py", "x = 1\n")

        parser = CodeDependencyParser(root_dir=str(self.root_path), cache_file=str(self.cache_file))
        parser.scan()
        self.assertEqual(len(parser.edges), 1)

        parser.cache["files"]["proj/a.py"]["raw_imports"] = []
        parser.scan(force_rebuild=False)
        self.assertEqual(len(parser.edges), 0, "Без force_rebuild должен использоваться кэш")

        parser.scan(force_rebuild=True)
        self.assertEqual(len(parser.edges), 1, "С force_rebuild=True связи должны восстановиться!")

    def test_path_traversal_protection_in_target_dirs(self) -> None:
        """
        Проверяет, что передача ``../../../etc`` в ``target_dirs`` блокируется песочницей.
        """
        self._write_file("safe_proj/main.py", "print('ok')\n")
        parser = CodeDependencyParser(root_dir=str(self.root_path), cache_file=str(self.cache_file))
        parser.scan(target_dirs=["../../../etc", "safe_proj"])

        for rel_path in parser.nodes:
            self.assertTrue(rel_path.startswith("safe_proj/"), f"Обнаружен выход за пределы песочницы: {rel_path}")


if __name__ == "__main__":
    unittest.main()