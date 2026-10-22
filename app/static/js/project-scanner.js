/**
 * @fileoverview Фасад сканера каталогов в браузере с полнотекстовым разбором зависимостей
 * (ESM, CommonJS, Python, Dart) и контроллером кнопки «Пересканировать проект».
 * @module projectScanner
 */

const ALLOWED_EXTS = new Set(['.py', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.dart']);

/**
 * Сохраненный дескриптор последней открытой локальной папки для быстрого пересканирования без диалога.
 * @type {FileSystemDirectoryHandle|null}
 */
let lastDirectoryHandle = null;

/**
 * Проверяет совпадение имени файла с маской фильтрации.
 *
 * @param {string} filename - Имя проверяемого файла.
 * @param {string} mask - Маска (поддерживает `*`, `?` или подстроку).
 * @returns {boolean} True, если файл соответствует маске.
 */
export function matchFileMask(filename, mask) {
    if (!filename || !mask) return false;
    const trimmed = mask.trim();
    if (!trimmed) return false;

    if (trimmed.includes('*') || trimmed.includes('?')) {
        const escaped = trimmed
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        return new RegExp(`^${escaped}$`, 'i').test(filename);
    }
    return filename.toLowerCase().includes(trimmed.toLowerCase());
}

/**
 * Проверяет, должен ли файл быть пропущен согласно списку масок исключений.
 *
 * @param {string} filename - Имя файла.
 * @param {string[]} [masks=[]] - Список масок исключения.
 * @returns {boolean} True, если файл игнорируется.
 */
export function isFileIgnored(filename, masks = []) {
    return Array.isArray(masks) && masks.some(m => matchFileMask(filename, m));
}

/**
 * Открывает системный диалог выбора директории в режиме чтения и запоминает handle для рескана.
 *
 * @async
 * @returns {Promise<FileSystemDirectoryHandle|null>} Дескриптор директории или null при отмене.
 */
export async function pickProjectDirectoryReadOnly() {
    if (!('showDirectoryPicker' in window)) return null;
    try {
        const handle = await window.showDirectoryPicker({ id: 'codemap-dir', mode: 'read' });
        lastDirectoryHandle = handle;
        return handle;
    } catch (err) {
        if (err.name === 'AbortError') return null;
        throw err;
    }
}

/**
 * Возвращает последний выбранный дескриптор локальной директории.
 *
 * @returns {FileSystemDirectoryHandle|null}
 */
export function getLastDirectoryHandle() {
    return lastDirectoryHandle;
}

/**
 * Рекурсивно сканирует локальную директорию через File System Access API.
 *
 * @async
 * @param {FileSystemDirectoryHandle} dirHandle - Дескриптор директории.
 * @param {string} [currentPath=''] - Относительный путь текущей папки.
 * @param {Object} [ignoreSettings={}] - Настройки фильтрации (`excludeDirs`, `excludeFiles`).
 * @returns {Promise<Array<Object>>} Массив прочитанных файлов с метаданными и содержимым.
 */
export async function scanLocalDirectory(dirHandle, currentPath = '', ignoreSettings = {}) {
    if (currentPath === '' && dirHandle) {
        lastDirectoryHandle = dirHandle;
    }

    const files = [];
    const exDirs = new Set(
        ignoreSettings.excludeDirs || [
            'node_modules', '.git', '.next', 'dist', 'build',
            'venv', 'env', '__pycache__', '.dart_tool', 'l10n'
        ]
    );
    const exFiles = ignoreSettings.excludeFiles || ['.g.dart', 'freezed.dart', 'app_localizations_', '*.min.js'];

    for await (const [name, handle] of dirHandle.entries()) {
        if (exDirs.has(name) || name.startsWith('.')) continue;
        const relPath = currentPath ? `${currentPath}/${name}` : name;

        if (handle.kind === 'directory') {
            const nested = await scanLocalDirectory(handle, relPath, ignoreSettings);
            files.push(...nested);
        } else if (handle.kind === 'file') {
            if (isFileIgnored(name, exFiles)) continue;

            const dotIndex = name.lastIndexOf('.');
            if (dotIndex === -1) continue;
            const ext = name.substring(dotIndex).toLowerCase();

            if (ALLOWED_EXTS.has(ext)) {
                try {
                    const fObj = await handle.getFile();
                    const content = await fObj.text();
                    files.push({
                        id: relPath,
                        name,
                        path: relPath,
                        content,
                        lines: content.split('\n').length,
                        ext
                    });
                } catch (e) {
                    console.warn(`Ошибка чтения файла: ${relPath}`, e);
                }
            }
        }
    }
    return files;
}

/**
 * Извлекает все импорты из текста файла (включая многострочные `import { ... } from '...'`).
 *
 * Решает проблему, при которой построчный `.split('\n')` и некорректная регулярка
 * пропускали все стандартные ES-импорты вида `import { appState } from './state.js'`.
 *
 * @param {string} content - Полный исходный код файла.
 * @param {string} ext - Расширение файла с точкой.
 * @returns {Array<{targetModule: string, type: string}>} Список найденных спецификаторов.
 */
function extractRawImportsFromContent(content, ext) {
    const results = [];
    if (!content) return results;

    // Удаляем блочные и однострочные комментарии для защиты от ложных срабатываний
    const cleanContent = content.replace(/\/\/.*?$|\/\*[\s\S]*?\*\//gm, '');

    if (ext === '.py') {
        const lines = content.split('\n');
        for (let line of lines) {
            line = line.trim();
            if (!line || line.startsWith('#')) continue;

            const fromM = line.match(/^from\s+(\.*[\w\.]*)\s+import\s+([\w\.,\s\*]+)/);
            if (fromM) {
                const baseMod = fromM[1];
                if (baseMod) {
                    results.push({ targetModule: baseMod, type: 'from_import' });
                }
                const importedNames = fromM[2].split(',');
                for (const rawName of importedNames) {
                    const cleanName = rawName.trim().split(/\s+as\s+/)[0].trim();
                    if (cleanName && cleanName !== '*') {
                        const sep = baseMod && !baseMod.endsWith('.') ? '.' : '';
                        results.push({ targetModule: `${baseMod}${sep}${cleanName}`, type: 'from_import' });
                    }
                }
                continue;
            }

            const impM = line.match(/^import\s+([\w\.,\s]+)/);
            if (impM) {
                for (const part of impM[1].split(',')) {
                    const cleanPart = part.trim().split(/\s+as\s+/)[0].trim();
                    if (cleanPart) {
                        results.push({ targetModule: cleanPart, type: 'import' });
                    }
                }
            }
        }
    } else if (ext === '.dart') {
        // Игнорируем 'part of', т.к. это обратная связь к родительскому файлу
        const dartRe = /^\s*(?!part\s+of\b)(import|part|export)\s+['"]([^'"]+)['"]/gm;
        let m;
        while ((m = dartRe.exec(cleanContent)) !== null) {
            const keyword = m[1];
            const spec = m[2].trim();
            if (spec && !spec.startsWith('dart:') && !spec.startsWith('package:flutter/')) {
                results.push({
                    targetModule: spec,
                    type: keyword === 'export' ? 'export' : 'import'
                });
            }
        }
    } else {
        // 1. Статические однострочные и многострочные import / export ... from '...'
        const staticEsmRe = /\b(import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"\r\n]+)['"]/g;
        let m;
        while ((m = staticEsmRe.exec(cleanContent)) !== null) {
            const keyword = m[1];
            const spec = m[2].trim();
            if (spec) {
                results.push({
                    targetModule: spec,
                    type: keyword === 'export' ? 'export' : 'import'
                });
            }
        }

        // 2. Динамические import('...') и CommonJS require('...')
        const dynamicRe = /\b(?:require|import)\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g;
        while ((m = dynamicRe.exec(cleanContent)) !== null) {
            const spec = m[1].trim();
            if (spec) {
                results.push({ targetModule: spec, type: 'dynamic' });
            }
        }

        // 3. Ссылки на тестируемые модули внутри тестов (например, '../graph-engine.js')
        const testRefRe = /['"]((?:\.{1,2}\/|\/static\/js\/)[^'"\r\n]+\.(?:js|ts|mjs|jsx|tsx))['"]/g;
        while ((m = testRefRe.exec(cleanContent)) !== null) {
            const spec = m[1].trim();
            if (spec) {
                results.push({ targetModule: spec, type: 'test_usage' });
            }
        }
    }

    return results;
}

/**
 * Строит граф узлов и зависимостей из массива отсканированных файлов.
 *
 * @param {Array<Object>} rawFiles - Список файлов из `scanLocalDirectory`.
 * @returns {Array<Object>} Массив узлов с разрешенными зависимостями `dependencies`.
 */
export function buildGraphFromScannedFiles(rawFiles) {
    const allPaths = rawFiles.map(f => f.id);
    const allPathsSet = new Set(allPaths);

    return rawFiles.map(file => {
        const deps = [];
        const rawImports = extractRawImportsFromContent(file.content, file.ext);

        for (const { targetModule, type } of rawImports) {
            const resolved = resolveImportPath(file.id, targetModule, allPaths, allPathsSet);
            if (resolved && resolved !== file.id && !deps.some(d => d.target === resolved)) {
                deps.push({ target: resolved, type, statement: targetModule });
            }
        }

        const parts = file.id.split('/');
        const folder = parts.length > 1 ? parts[parts.length - 2] : 'root';

        return {
            id: file.id,
            name: file.name,
            folder,
            role: file.id.includes('test') ? 'test suite' : 'module',
            lines: file.lines,
            language: file.ext === '.py' ? 'Python' : (file.ext === '.dart' ? 'Dart' : 'TypeScript/JS'),
            tags: [file.ext.replace('.', '').toUpperCase(), folder],
            exports: [],
            content: file.content,
            dependencies: deps
        };
    });
}

/**
 * Разрешает строковый спецификатор импорта в существующий путь из `allPaths`.
 *
 * Корректно обрабатывает относительные пути (`./`, `../`), веб-пути статики (`/static/js/...`),
 * точечные пути Python (`parser.core`, `from .cache import ...`) и пакеты Dart.
 *
 * @param {string} currentFile - Относительный путь текущего файла.
 * @param {string} targetModule - Строка импорта.
 * @param {string[]} allPaths - Массив всех путей проекта.
 * @param {Set<string>} [allPathsSet] - Множество всех путей для быстрого $O(1)$ поиска.
 * @returns {string|null} Найденный путь в проекте или `null`.
 */
export function resolveImportPath(currentFile, targetModule, allPaths, allPathsSet = new Set(allPaths)) {
    if (!targetModule) return null;

    const cleanTarget = targetModule.split('?')[0].split('#')[0].trim();
    if (!cleanTarget) return null;

    const curDir = currentFile.includes('/')
        ? currentFile.substring(0, currentFile.lastIndexOf('/'))
        : '';

    const tryExtensions = [
        '', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.dart',
        '/index.js', '/index.ts', '/index.jsx', '/index.tsx', '/__init__.py'
    ];

    const normalizeSegments = (pathStr) => {
        const stack = [];
        for (const seg of pathStr.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') stack.pop();
            else stack.push(seg);
        }
        return stack.join('/');
    };

    // 1. Относительные пути JS/TS/Dart ('./state.js', '../ui.js')
    if (cleanTarget.startsWith('./') || cleanTarget.startsWith('../')) {
        const combined = curDir ? `${curDir}/${cleanTarget}` : cleanTarget;
        const norm = normalizeSegments(combined);
        const stripped = norm.replace(/\.(js|jsx|mjs|cjs)$/, '');

        for (const base of [norm, stripped]) {
            for (const ext of tryExtensions) {
                if (allPathsSet.has(base + ext)) return base + ext;
            }
        }
    }

    // 2. Относительные точечные импорты Python ('.cache', '..utils')
    if (cleanTarget.startsWith('.') && !cleanTarget.startsWith('./') && !cleanTarget.startsWith('../')) {
        const level = cleanTarget.length - cleanTarget.replace(/^\.+/, '').length;
        const cleanMod = cleanTarget.replace(/^\.+/, '').replace(/\./g, '/');
        let baseParts = curDir ? curDir.split('/') : [];
        for (let i = 0; i < level - 1; i++) {
            baseParts.pop();
        }
        const prefix = baseParts.join('/');
        const combined = prefix ? (cleanMod ? `${prefix}/${cleanMod}` : prefix) : cleanMod;
        for (const ext of ['.py', '/__init__.py', '']) {
            if (allPathsSet.has(combined + ext)) return combined + ext;
        }
    }

    // 3. Алиасы '@/' и '~/' и абсолютные веб-пути '/static/...'
    if (cleanTarget.startsWith('@/') || cleanTarget.startsWith('~/') || cleanTarget.startsWith('/')) {
        const sub = cleanTarget.replace(/^(@\/|~\/|\/+)/, '');
        for (const prefix of ['', 'src/', 'app/', 'lib/']) {
            const candidate = prefix + sub;
            for (const ext of tryExtensions) {
                if (allPathsSet.has(candidate + ext)) return candidate + ext;
            }
        }
    }

    // 4. Пакеты Dart ('package:pkg_name/screens/home.dart')
    if (cleanTarget.startsWith('package:')) {
        const parts = cleanTarget.replace('package:', '').split('/');
        if (parts.length > 1) {
            const subPath = 'lib/' + parts.slice(1).join('/');
            if (allPathsSet.has(subPath)) return subPath;
            for (const p of allPaths) {
                if (p.endsWith('/' + subPath)) return p;
            }
        }
    }

    // 5. Точечные пути Python ('parser.core' -> 'parser/core.py') и поиск по суффиксу/имени файла
    const slashTarget = cleanTarget.replace(/\./g, '/');
    for (const ext of ['', '.py', '/__init__.py', '.js', '.ts', '.dart']) {
        const candidate = slashTarget + ext;
        if (allPathsSet.has(candidate)) return candidate;
        const inCurDir = curDir ? `${curDir}/${candidate}` : candidate;
        if (allPathsSet.has(inCurDir)) return inCurDir;
    }

    // 6. Поиск по имени модуля среди всех файлов проекта (включая .js / .jsx!)
    const baseFileName = cleanTarget.split('/').pop().replace(/\.(py|js|jsx|ts|tsx|dart)$/, '');
    const validExts = ['.js', '.jsx', '.ts', '.tsx', '.py', '.dart'];

    // Сначала ищем в той же папке, где лежит currentFile
    for (const ext of validExts) {
        const sameFolderCandidate = curDir ? `${curDir}/${baseFileName}${ext}` : `${baseFileName}${ext}`;
        if (allPathsSet.has(sameFolderCandidate)) return sameFolderCandidate;
    }

    // Затем ищем по всему проекту
    for (const p of allPaths) {
        for (const ext of validExts) {
            if (p === `${baseFileName}${ext}` || p.endsWith(`/${baseFileName}${ext}`)) {
                return p;
            }
        }
    }

    return null;
}

/**
 * Монтирует кнопку «🔄 Пересканировать проект» в верхнюю панель навигации.
 *
 * Поддерживает оба режима работы приложения:
 * 1. Если открыта локальная папка через браузер (`lastDirectoryHandle`), перечитывает файлы с диска.
 * 2. Если проект открыт с сервера, вызывает `POST /api/rescan` со сбросом серверного кэша.
 *
 * @param {Function} [onRescanSuccess] - Коллбэк для передачи обновленных данных графа в UI.
 * @returns {void}
 */
export function mountRescanProjectButton(onRescanSuccess) {
    if (document.getElementById('btn-rescan-project')) return;

    const styleId = 'codemap-rescan-btn-styles';
    if (!document.getElementById(styleId)) {
        const style = document.createElement('style');
        style.id = styleId;
        style.textContent = `
            .codemap-rescan-btn {
                display: inline-flex;
                align-items: center;
                gap: 6px;
                height: 32px;
                padding: 0 12px;
                margin-left: 8px;
                background: rgba(56, 189, 248, 0.12);
                border: 1px solid rgba(56, 189, 248, 0.35);
                border-radius: 8px;
                color: #38bdf8;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.18s ease;
            }
            .codemap-rescan-btn:hover:not(:disabled) {
                background: rgba(56, 189, 248, 0.22);
                border-color: #38bdf8;
                color: #ffffff;
            }
            .codemap-rescan-btn:disabled {
                opacity: 0.6;
                cursor: wait;
            }
            .codemap-rescan-btn.is-spinning svg {
                animation: codemapSpin 0.8s linear infinite;
            }
            @keyframes codemapSpin {
                from { transform: rotate(0deg); }
                to { transform: rotate(360deg); }
            }
        `;
        document.head.appendChild(style);
    }

    const btn = document.createElement('button');
    btn.id = 'btn-rescan-project';
    btn.type = 'button';
    btn.className = 'codemap-rescan-btn';
    btn.title = 'Пересканировать файлы проекта со сбросом кэша';
    btn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
            <path d="M3 3v5h5"/>
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/>
            <path d="M16 16h5v5"/>
        </svg>
        <span class="codemap-rescan-btn__text">Пересканировать</span>
    `;

    btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const textSpan = btn.querySelector('.codemap-rescan-btn__text');
        const oldText = textSpan.textContent;

        try {
            btn.disabled = true;
            btn.classList.add('is-spinning');
            textSpan.textContent = 'Сканирование...';

            // 1. Если проект был открыт через браузерный File System Access API
            if (lastDirectoryHandle) {
                const rawFiles = await scanLocalDirectory(lastDirectoryHandle);
                const scannedGraph = buildGraphFromScannedFiles(rawFiles);
                if (typeof onRescanSuccess === 'function') {
                    await onRescanSuccess({ mode: 'local', files: scannedGraph });
                } else {
                    window.dispatchEvent(new CustomEvent('codemap:local-rescan', { detail: scannedGraph }));
                }
            } else {
                // 2. Серверный рескан через FastAPI (/api/rescan или /api/graph?refresh=true)
                const res = await fetch('/api/graph?refresh=true', { cache: 'no-store' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const serverData = await res.json();
                if (typeof onRescanSuccess === 'function') {
                    await onRescanSuccess({ mode: 'server', data: serverData });
                } else {
                    window.location.reload();
                }
            }

            textSpan.textContent = 'Обновлено!';
            setTimeout(() => { textSpan.textContent = oldText; }, 1200);
        } catch (e) {
            console.error('Ошибка пересканирования:', e);
            textSpan.textContent = 'Ошибка';
            setTimeout(() => { textSpan.textContent = oldText; }, 2000);
        } finally {
            btn.disabled = false;
            btn.classList.remove('is-spinning');
        }
    });

    // Вставляем кнопку рядом с селектором проекта в шапке
    const targetContainer =
        document.querySelector('.project-selector, .topbar-left, .header-left') ||
        document.querySelector('header, .topbar, .navbar');

    if (targetContainer) {
        targetContainer.appendChild(btn);
    }
}

if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => mountRescanProjectButton());
}