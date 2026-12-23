"""
Веб-приложение FastAPI для интерактивной визуализации архитектурных связей и экспорта кода.

Реализует REST API управления настройками сканирования, принудительного пересканирования
проекта со сбросом кэша, проводник по папкам проектов, расчет изолированных бандлов,
генерацию графа и экспорт контекста для LLM.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import threading
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field

from inspector import list_directory_entries
from parser import CodeDependencyParser

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

#: Базовая директория для исходного кода проектов (по умолчанию ``/projects``).
CODE_DIR: str = os.path.abspath(os.getenv("CODE_DIR", "/projects"))

#: Каталог для хранения персистентных данных: ``settings.json`` и ``cache.json``.
DATA_DIR: str = os.path.abspath(
    os.getenv("DATA_DIR", os.path.join(os.path.dirname(__file__), "data"))
)
os.makedirs(DATA_DIR, exist_ok=True)

SETTINGS_FILE: str = os.path.join(DATA_DIR, "settings.json")
CACHE_FILE: str = os.path.join(DATA_DIR, "cache.json")

#: Максимальный размер экспортируемого текста в байтах (защита от OOM, 20 МБ).
MAX_EXPORT_BYTES: int = 20 * 1024 * 1024

analyzer: CodeDependencyParser = CodeDependencyParser(root_dir=CODE_DIR, cache_file=CACHE_FILE)

_settings_lock: threading.Lock = threading.Lock()
_scan_async_lock: asyncio.Lock = asyncio.Lock()


class SettingsModel(BaseModel):
    """
    Схема настроек фильтрации и выбора директорий для сканирования.

    :ivar selected_dirs: Список относительных путей выбранных проектов.
    :vartype selected_dirs: List[str]
    :ivar exclude_dirs: Строка исключаемых папок через запятую.
    :vartype exclude_dirs: str
    :ivar extensions: Строка разрешенных расширений через запятую.
    :vartype extensions: str
    :ivar exclude_files: Строка исключаемых суффиксов/подстрок файлов через запятую.
    :vartype exclude_files: str
    """

    selected_dirs: List[str] = Field(default_factory=list)
    exclude_dirs: str = Field(
        default=(
            "node_modules, .next, .git, venv, env, build, "
            ".dart_tool, __pycache__, dist, .gradle, ios, android, l10n"
        )
    )
    extensions: str = Field(default=".js, .jsx, .ts, .tsx, .mjs, .cjs, .py, .dart")
    exclude_files: str = Field(default="freezed.dart, .g.dart, app_localizations_")


class ExportRequest(BaseModel):
    """
    Схема запроса на экспорт исходного кода выбранных файлов.

    :ivar files: Список относительных путей к файлам в графе.
    :vartype files: List[str]
    :ivar node: Имя корневого узла для формирования заголовка файла.
    :vartype node: str
    """

    files: List[str] = Field(..., min_length=1, description="Список относительных путей к файлам")
    node: str = Field(default="export", description="Имя целевого узла для названия файла")


def load_settings() -> Dict[str, Any]:
    """
    Потокобезопасно загружает параметры сканирования из ``settings.json``.

    :return: Словарь с актуальными настройками.
    :rtype: Dict[str, Any]
    """
    defaults = SettingsModel().model_dump()
    with _settings_lock:
        if os.path.exists(SETTINGS_FILE):
            try:
                with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    defaults.update(data)
            except (OSError, json.JSONDecodeError) as e:
                logger.warning("Ошибка чтения %s, используются настройки по умолчанию: %s", SETTINGS_FILE, e)
    return defaults


def perform_scan(cfg: Dict[str, Any], force_rebuild: bool = False) -> None:
    """
    Выполняет синхронное сканирование проектов на основе словаря конфигурации.

    :param cfg: Словарь параметров сканирования.
    :type cfg: Dict[str, Any]
    :param force_rebuild: Если ``True``, сбрасывает mtime-кэш и перепарсивает все файлы с нуля.
    :type force_rebuild: bool
    """
    if not os.path.isdir(CODE_DIR):
        logger.warning("Базовая директория проектов CODE_DIR (%s) не существует.", CODE_DIR)
        return

    ex_dirs = [d.strip() for d in cfg.get("exclude_dirs", "").split(",") if d.strip()]
    exts = [e.strip() for e in cfg.get("extensions", "").split(",") if e.strip()]
    ex_files = [f.strip() for f in cfg.get("exclude_files", "").split(",") if f.strip()]
    selected_dirs = cfg.get("selected_dirs", [])
    if isinstance(selected_dirs, str):
        selected_dirs = [d.strip() for d in selected_dirs.split(",") if d.strip()]

    analyzer.scan(
        exclude_dirs_list=ex_dirs,
        extensions_list=exts,
        exclude_files_list=ex_files,
        target_dirs=selected_dirs,
        force_rebuild=force_rebuild,
    )


async def trigger_scan_singleflight(cfg: Dict[str, Any], force_rebuild: bool = False) -> None:
    """
    Запускает сканирование в фоновом потоке с защитой от дублирующихся параллельных запусков.

    Если передан ``force_rebuild=True``, гарантирует выполнение полного пересканирования
    даже если предыдущее фоновое сканирование только что завершилось.

    :param cfg: Словарь параметров сканирования.
    :type cfg: Dict[str, Any]
    :param force_rebuild: Принудительно очистить кэш импортов перед сканированием.
    :type force_rebuild: bool
    """
    if _scan_async_lock.locked() and not force_rebuild:
        async with _scan_async_lock:
            return
    async with _scan_async_lock:
        await asyncio.to_thread(perform_scan, cfg, force_rebuild)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """
    Контекстный менеджер жизненного цикла приложения FastAPI.

    :param _app: Экземпляр FastAPI.
    :type _app: FastAPI
    :return: Асинхронный итератор жизненного цикла.
    :rtype: AsyncIterator[None]
    """
    try:
        cfg = load_settings()
        await trigger_scan_singleflight(cfg, force_rebuild=False)
    except Exception as e:
        logger.error("Ошибка первичного сканирования при старте сервера: %s", e)
    yield


app: FastAPI = FastAPI(
    title="Palma",
    description="Интерактивная архитектурная карта зависимостей исходного кода",
    version="1.4.0",
    lifespan=lifespan,
)

app.mount(
    "/static",
    StaticFiles(directory=os.path.join(os.path.dirname(__file__), "static")),
    name="static",
)

templates: Jinja2Templates = Jinja2Templates(
    directory=os.path.join(os.path.dirname(__file__), "templates")
)


@app.get("/health")
def health_check() -> Dict[str, str]:
    """
    Эндпоинт проверки работоспособности сервиса.

    :return: Статус ``{"status": "ok"}``.
    :rtype: Dict[str, str]
    """
    return {"status": "ok"}


@app.get("/", response_class=HTMLResponse)
async def read_index(request: Request) -> HTMLResponse:
    """
    Рендерит главную страницу приложения.

    :param request: Объект HTTP-запроса.
    :type request: Request
    :return: Шаблон ``index.html``.
    :rtype: HTMLResponse
    """
    return templates.TemplateResponse(request=request, name="index.html")


@app.get("/api/fs/projects")
def list_filesystem_projects() -> Dict[str, Any]:
    """
    Сканирует ``CODE_DIR`` и возвращает список доступных подкаталогов первого уровня.

    :raises HTTPException: При ошибке чтения базовой директории (HTTP 500).
    :return: Словарь со списком доступных каталогов проектов.
    :rtype: Dict[str, Any]
    """
    available_folders: List[Dict[str, Any]] = []

    if os.path.isdir(CODE_DIR):
        try:
            items = sorted(os.listdir(CODE_DIR), key=str.lower)
        except OSError as e:
            logger.error("Ошибка чтения директории %s: %s", CODE_DIR, e)
            raise HTTPException(status_code=500, detail="Не удалось прочитать каталог проектов")

        for item in items:
            if item.startswith(".") or "-task-" in item:
                continue
            full_item_path = os.path.join(CODE_DIR, item)
            try:
                if not os.path.isdir(full_item_path):
                    continue
                markers: List[str] = []
                if os.path.isfile(os.path.join(full_item_path, "package.json")):
                    markers.append("Node/JS")
                if os.path.isfile(os.path.join(full_item_path, "pubspec.yaml")):
                    markers.append("Dart/Flutter")
                if (
                    os.path.isfile(os.path.join(full_item_path, "requirements.txt"))
                    or os.path.isfile(os.path.join(full_item_path, "pyproject.toml"))
                ):
                    markers.append("Python")

                available_folders.append({
                    "name": item,
                    "path": item,
                    "markers": markers,
                })
            except OSError as e:
                logger.warning("Пропущен каталог %s из-за ошибки доступа: %s", full_item_path, e)

    return {
        "root_dir": CODE_DIR,
        "available_projects": available_folders,
    }


@app.get("/api/fs/browse")
def browse_filesystem(path: Optional[str] = Query(default=None)) -> Dict[str, Any]:
    """
    Предоставляет безопасную навигацию по подпапкам внутри песочницы ``CODE_DIR``.

    :param path: Относительный путь внутри ``CODE_DIR``.
    :type path: Optional[str]
    :return: Структура текущей директории.
    :rtype: Dict[str, Any]
    """
    target = os.path.join(CODE_DIR, path) if path else CODE_DIR
    return list_directory_entries(target_path=target, base_jail=CODE_DIR)


@app.get("/api/graph")
async def get_graph(refresh: bool = False) -> Dict[str, Any]:
    """
    Возвращает актуальный граф зависимостей.

    При ``refresh=True`` выполняет полное пересканирование выбранных проектов со сбросом кэша.

    :param refresh: Флаг принудительной реиндексации со сбросом mtime-кэша.
    :type refresh: bool
    :return: Узлы, рёбра, циклические зависимости и выбранные папки.
    :rtype: Dict[str, Any]
    """
    cfg = await asyncio.to_thread(load_settings)
    if refresh:
        await trigger_scan_singleflight(cfg, force_rebuild=True)

    snapshot = await asyncio.to_thread(analyzer.get_snapshot)
    snapshot["selected_dirs"] = cfg.get("selected_dirs", [])
    return snapshot


@app.post("/api/rescan")
async def rescan_project() -> Dict[str, Any]:
    """
    Выполняет принудительное полное пересканирование проекта (кнопка «Пересканировать проект»).

    Полностью очищает mtime-кэш, заново извлекает импорты из всех файлов и возвращает свежий граф.

    :return: Обновленный объект графа (``nodes``, ``edges``, ``circular_edges``, ``selected_dirs``).
    :rtype: Dict[str, Any]
    """
    cfg = await asyncio.to_thread(load_settings)
    await trigger_scan_singleflight(cfg, force_rebuild=True)
    snapshot = await asyncio.to_thread(analyzer.get_snapshot)
    snapshot["selected_dirs"] = cfg.get("selected_dirs", [])
    return snapshot


@app.get("/api/bundle")
def get_node_bundle(
    node: str = Query(..., description="Относительный путь корневого файла"),
    max_depth: Optional[int] = Query(default=None, ge=1, le=15, description="Глубина транзитивных импортов"),
    pinned: Optional[str] = Query(default=None, description="Закрепленные файлы через запятую"),
) -> Dict[str, Any]:
    """
    Вычисляет изолированный состав Бандла для выбранного файла без захвата всего проекта.

    :param node: Относительный путь стартового узла (``rel_path``).
    :type node: str
    :param max_depth: Максимальная глубина обхода исходящих зависимостей.
    :type max_depth: int
    :param pinned: Опциональная строка закрепленных файлов через запятую.
    :type pinned: Optional[str]
    :raises HTTPException: Если узел не найден в графе (HTTP 404).
    :return: Список файлов бандла, их количество и суммарное число строк кода (LOC).
    :rtype: Dict[str, Any]
    """
    nodes_map = analyzer.get_nodes_map_copy()
    if node not in nodes_map:
        raise HTTPException(status_code=404, detail="Узел не найден в графе")

    pinned_list = [p.strip() for p in pinned.split(",") if p.strip()] if pinned else None
    bundle_files = analyzer.get_smart_bundle(
        start_node=node,
        max_depth=max_depth,
        pinned_nodes=pinned_list,
    )
    total_lines = sum(nodes_map[f].get("lines", 0) for f in bundle_files if f in nodes_map)

    return {
        "root": node,
        "count": len(bundle_files),
        "total_lines": total_lines,
        "files": bundle_files,
    }


@app.get("/api/settings")
def get_settings() -> Dict[str, Any]:
    """
    Возвращает текущую конфигурацию сканирования.

    :return: Объект настроек.
    :rtype: Dict[str, Any]
    """
    return load_settings()


@app.post("/api/settings")
def save_settings(payload: SettingsModel) -> Dict[str, str]:
    """
    Сохраняет обновленные настройки сканирования в ``settings.json``.

    :param payload: Валидированная модель настроек.
    :type payload: SettingsModel
    :raises HTTPException: При ошибке записи (HTTP 500).
    :return: Статус выполнения ``{"status": "ok"}``.
    :rtype: Dict[str, str]
    """
    with _settings_lock:
        try:
            current = SettingsModel().model_dump()
            if os.path.exists(SETTINGS_FILE):
                try:
                    with open(SETTINGS_FILE, "r", encoding="utf-8") as f:
                        existing = json.load(f)
                    if isinstance(existing, dict):
                        current.update(existing)
                except (OSError, json.JSONDecodeError):
                    pass

            current.update(payload.model_dump(exclude_unset=True))
            tmp_file = f"{SETTINGS_FILE}.tmp.{os.getpid()}"
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(current, f, indent=4, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_file, SETTINGS_FILE)
            return {"status": "ok"}
        except OSError as e:
            logger.error("Ошибка сохранения настроек %s: %s", SETTINGS_FILE, e)
            raise HTTPException(status_code=500, detail="Внутренняя ошибка при сохранении настроек")


@app.post("/api/export")
def export_code_post(payload: ExportRequest) -> Response:
    """
    Формирует монолитный текстовый файл с исходным кодом запрошенных путей.

    :param payload: Модель запроса со списком файлов и именем узла.
    :type payload: ExportRequest
    :raises HTTPException: При превышении лимита размера экспорта (HTTP 413).
    :return: Файл для скачивания.
    :rtype: Response
    """
    nodes_map = analyzer.get_nodes_map_copy()
    output: List[str] = []
    total_bytes = 0
    unique_files = list(dict.fromkeys(payload.files))

    for rel_path in unique_files:
        file_data = nodes_map.get(rel_path)
        if not file_data:
            continue

        full_path = file_data["path"]
        if not analyzer.is_safe_path(full_path):
            continue

        header = (
            "// ========================================================\n"
            f"// FILE: {rel_path}\n"
            "// ========================================================\n\n"
        )
        output.append(header)
        total_bytes += len(header.encode("utf-8"))

        try:
            with open(full_path, "r", encoding="utf-8", errors="ignore") as f:
                content_chunk = f.read()
            total_bytes += len(content_chunk.encode("utf-8"))
            if total_bytes > MAX_EXPORT_BYTES:
                raise HTTPException(status_code=413, detail="Превышен допустимый размер экспорта (20 МБ)")
            output.append(content_chunk)
        except OSError as e:
            logger.warning("Ошибка чтения файла при экспорте %s: %s", full_path, e)
            output.append("// Ошибка чтения содержимого файла")
        output.append("\n\n")

    content_bytes = "".join(output).encode("utf-8")
    safe_node = re.sub(r"[^A-Za-z0-9._-]", "_", payload.node)[:100] or "export"

    return Response(
        content=content_bytes,
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="export_{safe_node}.txt"'},
    )


@app.post("/api/export_ai")
def export_code_ai(payload: ExportRequest) -> Dict[str, Any]:
    """
    Форматирует выбранные файлы проекта в Markdown/XML для контекста языковых моделей (LLM).

    :param payload: Модель запроса со списком файлов.
    :type payload: ExportRequest
    :raises HTTPException: При превышении лимита размера экспорта (HTTP 413).
    :return: Словарь с полями ``text`` (Markdown/XML) и ``files`` (путь → содержимое).
    :rtype: Dict[str, Any]
    """
    nodes_map = analyzer.get_nodes_map_copy()
    output: List[str] = []
    files_map: Dict[str, str] = {}
    total_bytes = 0
    unique_files = list(dict.fromkeys(payload.files))

    for rel_path in unique_files:
        file_data = nodes_map.get(rel_path)
        if not file_data:
            continue

        full_path = file_data["path"]
        if not analyzer.is_safe_path(full_path):
            continue

        output.append(f"### Файл: `{rel_path}`")
        output.append(f'<file path="{rel_path}">')
        try:
            with open(full_path, "r", encoding="utf-8", errors="ignore") as f:
                content_chunk = f.read()
            total_bytes += len(content_chunk.encode("utf-8"))
            if total_bytes > MAX_EXPORT_BYTES:
                raise HTTPException(status_code=413, detail="Превышен допустимый размер экспорта (20 МБ)")
            output.append(content_chunk)
            files_map[rel_path] = content_chunk
        except OSError as e:
            logger.warning("Ошибка чтения файла при AI-экспорте %s: %s", full_path, e)
            output.append("// Ошибка чтения содержимого файла")
        output.append("</file>\n")

    return {"text": "\n".join(output), "files": files_map}