/**
 * @fileoverview Сканер локальных каталогов в браузере с корректным разбором
 * импортов (ESM, CommonJS, Python, Dart) и кнопкой «Пересканировать».
 * @module projectScanner
 */

const ALLOWED_EXTS = new Set(['.py', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.dart']);

let lastDirectoryHandle = null;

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

export function isFileIgnored(filename, masks = []) {
    return Array.isArray(masks) && masks.some(m => matchFileMask(filename, m));
}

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

export function getLastDirectoryHandle() {
    return lastDirectoryHandle;
}

export async function scanLocalDirectory(dirHandle, currentPath = '', ignoreSettings = {}) {
    if (currentPath === '' && dirHandle) {
        lastDirectoryHandle = dirHandle;
    }

    const files = [];
    const exDirs = new Set(
        ignoreSettings.excludeDirs || [
            'node_modules', '.git', '.next', 'dist', 'build',
            'venv', '.venv', 'env', '__pycache__', '.dart_tool', 'l10n'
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
 * Удаляет однострочные и блочные комментарии, не затрагивая строковые литералы (https:// и т.п.).
 */
function stripCommentsPreserveStrings(code) {
    const tokenRe = /('(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`)|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g;
    return code.replace(tokenRe, (match, str) => (str ? str : ' '));
}

function extractRawImportsFromContent(content, ext) {
    const results = [];
    if (!content) return results;

    if (ext === '.py') {
        const lines = content.split('\n');
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;

            const fromM = line.match(/^from\s+(\.*[\w.]*)\s+import\s+([\w.,\s*]+)/);
            if (fromM) {
                const baseMod = fromM[1];
                const importedNames = fromM[2]
                    .split(',')
                    .map(s => s.trim().split(/\s+as\s+/)[0].trim())
                    .filter(Boolean);
                const hasExplicitNames = importedNames.some(n => n !== '*');
                const isDotsOnly = /^\.+$/.test(baseMod);

                if (baseMod && (!isDotsOnly || !hasExplicitNames)) {
                    results.push({ targetModule: baseMod, type: 'from_import' });
                }
                for (const name of importedNames) {
                    if (name !== '*') {
                        const sep = baseMod && !baseMod.endsWith('.') ? '.' : '';
                        results.push({ targetModule: `${baseMod}${sep}${name}`, type: 'from_import' });
                    }
                }
                continue;
            }

            const impM = line.match(/^import\s+([\w.,\s]+)/);
            if (impM) {
                for (const part of impM[1].split(',')) {
                    const cleanPart = part.trim().split(/\s+as\s+/)[0].trim();
                    if (cleanPart) {
                        results.push({ targetModule: cleanPart, type: 'import' });
                    }
                }
            }
        }
        return results;
    }

    const clean = stripCommentsPreserveStrings(content);

    if (ext === '.dart') {
        const dartRe = /^\s*(?!part\s+of\b)(import|part|export)\s+['"]([^'"]+)['"]/gm;
        let m;
        while ((m = dartRe.exec(clean)) !== null) {
            const keyword = m[1];
            const spec = m[2].trim();
            if (spec && !spec.startsWith('dart:') && !spec.startsWith('package:flutter/')) {
                results.push({
                    targetModule: spec,
                    type: keyword === 'export' ? 'export' : 'import'
                });
            }
        }
        return results;
    }

    // JS / TS: раздельные точные паттерны (не путают `export const X = "..."` с импортом)
    const patterns = [
        { re: /\bimport\s+(?:type\s+)?[\w*{}\s,$]+?\s+from\s+['"]([^'"\r\n]+)['"]/g, type: 'import' },
        { re: /\bimport\s+['"]([^'"\r\n]+)['"]/g, type: 'import' },
        { re: /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+['"]([^'"\r\n]+)['"]/g, type: 're_export' },
        { re: /\b(?:require|import)\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g, type: 'dynamic' }
    ];

    for (const { re, type } of patterns) {
        let m;
        while ((m = re.exec(clean)) !== null) {
            const spec = m[1].trim();
            if (spec) results.push({ targetModule: spec, type });
        }
    }

    return results;
}

export function buildGraphFromScannedFiles(rawFiles) {
    const allPaths = rawFiles.map(f => f.id);
    const allPathsSet = new Set(allPaths);

    return rawFiles.map(file => {
        const deps = [];
        const isTestFile = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.|_test\.|^test_/.test(file.id);
        const rawImports = extractRawImportsFromContent(file.content, file.ext);

        for (const { targetModule, type } of rawImports) {
            const resolved = resolveImportPath(file.id, targetModule, allPaths, allPathsSet, file.ext);
            if (resolved && resolved !== file.id && !deps.some(d => d.target === resolved)) {
                deps.push({
                    target: resolved,
                    type: isTestFile ? 'test' : type,
                    statement: targetModule
                });
            }
        }

        const parts = file.id.split('/');
        const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : 'root';

        return {
            id: file.id,
            name: file.name,
            folder,
            role: isTestFile ? 'test suite' : 'module',
            lines: file.lines,
            language: file.ext === '.py' ? 'Python' : (file.ext === '.dart' ? 'Dart' : 'TypeScript/JS'),
            tags: [file.ext.replace('.', '').toUpperCase(), folder],
            exports: [],
            content: file.content,
            dependencies: deps
        };
    });
}

export function resolveImportPath(currentFile, targetModule, allPaths, allPathsSet = new Set(allPaths), currentExt = '') {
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

    // 1. Относительные пути ('./state.js', '../ui.js')
    if (cleanTarget.startsWith('./') || cleanTarget.startsWith('../')) {
        const combined = curDir ? `${curDir}/${cleanTarget}` : cleanTarget;
        const norm = normalizeSegments(combined);
        const stripped = norm.replace(/\.(js|jsx|mjs|cjs)$/, '');

        for (const base of [norm, stripped]) {
            for (const ext of tryExtensions) {
                if (allPathsSet.has(base + ext)) return base + ext;
            }
        }
        return null;
    }

    // 2. Относительные точечные импорты Python ('.cache', '..utils')
    if (currentExt === '.py' && cleanTarget.startsWith('.')) {
        const level = cleanTarget.length - cleanTarget.replace(/^\.+/, '').length;
        const cleanMod = cleanTarget.replace(/^\.+/, '').replace(/\./g, '/');
        const baseParts = curDir ? curDir.split('/') : [];
        for (let i = 0; i < level - 1; i++) {
            baseParts.pop();
        }
        const prefix = baseParts.join('/');
        const combined = prefix ? (cleanMod ? `${prefix}/${cleanMod}` : prefix) : cleanMod;
        for (const ext of ['.py', '/__init__.py']) {
            if (allPathsSet.has(combined + ext)) return combined + ext;
        }
        return null;
    }

    // 3. Алиасы '@/' и '~/' и абсолютные пути '/static/...'
    if (cleanTarget.startsWith('@/') || cleanTarget.startsWith('~/') || cleanTarget.startsWith('/')) {
        const sub = cleanTarget.replace(/^(@\/|~\/|\/+)/, '');
        for (const prefix of ['', 'src/', 'app/', 'lib/']) {
            const candidate = prefix + sub;
            const stripped = candidate.replace(/\.(js|jsx|mjs|cjs)$/, '');
            for (const base of [candidate, stripped]) {
                for (const ext of tryExtensions) {
                    if (allPathsSet.has(base + ext)) return base + ext;
                }
            }
        }
        return null;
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
        return null;
    }

    // 5. Абсолютные модульные пути Python ('parser.core' -> 'parser/core.py')
    if (currentExt === '.py') {
        const slashTarget = cleanTarget.replace(/\./g, '/');
        for (const prefix of ['', 'src/', 'app/']) {
            for (const ext of ['.py', '/__init__.py']) {
                const candidate = `${prefix}${slashTarget}${ext}`;
                if (allPathsSet.has(candidate)) return candidate;
            }
        }
    }

    // Голые имена внешних пакетов (JS/TS/Dart) не привязываем к локальным файлам
    return null;
}

export function mountRescanProjectButton(onRescanSuccess, getIgnoreSettings = null) {
    if (typeof document === 'undefined' || document.getElementById('btn-rescan-project')) return;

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

            if (lastDirectoryHandle) {
                const ignoreSettings = typeof getIgnoreSettings === 'function' ? getIgnoreSettings() : {};
                const rawFiles = await scanLocalDirectory(lastDirectoryHandle, '', ignoreSettings);
                const scannedGraph = buildGraphFromScannedFiles(rawFiles);
                if (typeof onRescanSuccess === 'function') {
                    await onRescanSuccess({ mode: 'local', files: scannedGraph });
                } else {
                    window.dispatchEvent(new CustomEvent('codemap:local-rescan', {
                        detail: { name: lastDirectoryHandle.name, files: scannedGraph }
                    }));
                }
            } else {
                const res = await fetch('/api/rescan', { method: 'POST', cache: 'no-store' });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const serverData = await res.json();
                if (typeof onRescanSuccess === 'function') {
                    await onRescanSuccess({ mode: 'server', data: serverData });
                } else {
                    window.dispatchEvent(new CustomEvent('codemap:server-rescan', { detail: serverData }));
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

    const targetContainer = document.querySelector('.header-left, .topbar-left, header');
    if (targetContainer) targetContainer.appendChild(btn);
}