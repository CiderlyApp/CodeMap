/**
 * @fileoverview Сервис экспорта файлов проекта, управления корзиной (PINNED),
 * формирования изолированных бандлов и копирования контекста для ИИ.
 * @module exportService
 */

import { appState } from './state.js';

/**
 * Множество относительных путей файлов, добавленных пользователем в корзину (PINNED).
 * @type {Set<string>}
 */
export const basketFilesSet = new Set();

/**
 * Проверяет, является ли узел глобальным агрегатором (роутером, локализацией, индексным хабом),
 * транзитивное раскрытие которого приведет к захвату всего проекта в бандл.
 *
 * @param {string} nodeId - Относительный путь к файлу.
 * @param {number} outDegree - Количество исходящих связей узла.
 * @returns {boolean} True, если узел является глобальным хабом.
 */
export function isAggregatorHub(nodeId, outDegree = 0) {
    if (!nodeId) return false;
    const lower = nodeId.toLowerCase();
    const hubPatterns = [
        'router_config.',
        'all_routes.',
        'app_routes.',
        '_routes.',
        'app_localizations',
        '/l10n/',
        '/index.ts',
        '/index.js'
    ];
    if (hubPatterns.some(pattern => lower.includes(pattern))) {
        return true;
    }
    return outDegree > 25;
}

/**
 * Добавляет указанный файл в корзину экспорта (PINNED).
 *
 * @param {string} filePath - Относительный путь к файлу в проекте.
 * @returns {void}
 */
export function addToBasket(filePath) {
    if (!filePath) return;

    const exists = (appState.allNodes || []).some(n => n.id === filePath);
    if (!exists) {
        alert(`Файл "${filePath}" не найден в сканируемом проекте!`);
        return;
    }

    basketFilesSet.add(filePath);
    if (window.UI && typeof window.UI.renderBasket === 'function') {
        window.UI.renderBasket(basketFilesSet, removeFromBasket);
    }
}

/**
 * Удаляет указанный файл из корзины экспорта.
 *
 * @param {string} filePath - Относительный путь к файлу.
 * @returns {void}
 */
export function removeFromBasket(filePath) {
    basketFilesSet.delete(filePath);
    if (window.UI && typeof window.UI.renderBasket === 'function') {
        window.UI.renderBasket(basketFilesSet, removeFromBasket);
    }
}

/**
 * Полностью очищает список выбранных в корзину файлов.
 *
 * @returns {void}
 */
export function clearBasket() {
    basketFilesSet.clear();
    if (window.UI && typeof window.UI.renderBasket === 'function') {
        window.UI.renderBasket(basketFilesSet, removeFromBasket);
    }
}

/**
 * Вычисляет дедуплицированный перечень файлов корзины и их ПРЯМЫХ исходящих импортов 1-го порядка.
 *
 * Не включает обратные зависимости (`e.to === fileId`), чтобы добавление базового модуля
 * (например, `state.js` или `app_routes.dart`) не затягивало в бандл все файлы проекта.
 *
 * @returns {string[]} Дедуплицированный массив относительных путей файлов.
 */
export function getDeduplicatedBasketFiles() {
    const combined = new Set(basketFilesSet);
    const edges = appState.allEdges || [];

    basketFilesSet.forEach(fileId => {
        const directImports = edges.filter(e => e.from === fileId).map(e => e.to);
        if (!isAggregatorHub(fileId, directImports.length)) {
            directImports.forEach(targetId => {
                if (!targetId.includes('app_localizations_')) {
                    combined.add(targetId);
                }
            });
        }
    });

    return Array.from(combined);
}

/**
 * Вычисляет строго изолированный транзитивный Бандл для выбранного узла.
 *
 * Обходит граф строго по направлению исходящих импортов (`edge.from -> edge.to`)
 * до глубины `maxDepth`, останавливаясь на глобальных роутерах и хабах.
 *
 * @param {string} rootNodeId - ID корневого файла.
 * @param {number} [maxDepth=4] - Максимальная глубина обхода зависимостей.
 * @returns {string[]} Упорядоченный список относительных путей файлов бандла.
 */
export function computeNodeSmartBundle(rootNodeId, maxDepth = 4) {
    if (!rootNodeId) return [];

    const edges = appState.allEdges || [];
    const outgoingMap = new Map();

    for (const edge of edges) {
        if (!edge || !edge.from || !edge.to) continue;
        if (!outgoingMap.has(edge.from)) {
            outgoingMap.set(edge.from, []);
        }
        outgoingMap.get(edge.from).push(edge.to);
    }

    const visited = new Set([rootNodeId]);
    const bundle = [rootNodeId];

    // Включаем закрепленные вручную файлы (PINNED) без их рекурсивного развертывания
    for (const pinnedId of basketFilesSet) {
        if (pinnedId && !visited.has(pinnedId)) {
            visited.add(pinnedId);
            bundle.push(pinnedId);
        }
    }

    const queue = [{ id: rootNodeId, depth: 0 }];

    while (queue.length > 0) {
        const { id: currId, depth } = queue.shift();
        if (depth >= maxDepth) continue;

        const targets = outgoingMap.get(currId) || [];
        if (currId !== rootNodeId && isAggregatorHub(currId, targets.length)) {
            continue;
        }

        for (const targetId of targets) {
            if (targetId.includes('app_localizations_') && currId.includes('app_localizations')) {
                continue;
            }
            if (!visited.has(targetId)) {
                visited.add(targetId);
                bundle.push(targetId);
                queue.push({ id: targetId, depth: depth + 1 });
            }
        }
    }

    return bundle;
}

/**
 * Собирает текстовый бандл локально в браузере (если проект открыт через showDirectoryPicker
 * и содержимое файлов уже хранится в `node.content`).
 *
 * @param {string[]} fileIds - Список ID файлов для сборки.
 * @param {'txt'|'ai'} format - Формат вывода ('txt' для скачивания, 'ai' для LLM).
 * @returns {string|null} Сформированный текст или `null`, если контент хранится только на сервере.
 */
function buildClientSideBundleText(fileIds, format = 'txt') {
    const nodesMap = new Map((appState.allNodes || []).map(n => [n.id, n]));
    const hasClientContent = fileIds.some(id => {
        const node = nodesMap.get(id);
        return node && typeof node.content === 'string';
    });

    if (!hasClientContent) return null;

    const chunks = [];
    for (const relPath of fileIds) {
        const node = nodesMap.get(relPath);
        if (!node || typeof node.content !== 'string') continue;

        if (format === 'ai') {
            chunks.push(`### Файл: \`${relPath}\`\n<file path="${relPath}">\n${node.content}\n</file>\n`);
        } else {
            chunks.push(
                `// ========================================================\n` +
                `// FILE: ${relPath}\n` +
                `// ========================================================\n\n` +
                `${node.content}\n\n`
            );
        }
    }
    return chunks.join('\n');
}

/**
 * Считывает выбранные чекбоксами связи из панели сайдбара или вычисляет умный бандл.
 *
 * Корректно сопоставляет как полные пути (`data-path`), так и короткие имена файлов (`label`),
 * исключая потерю узлов или захват всего проекта.
 *
 * @param {string} rootNodeId - ID основного файла.
 * @returns {string[]} Список относительных путей файлов.
 */
export function collectCheckedDependencies(rootNodeId) {
    if (!rootNodeId) return [];

    const files = [rootNodeId];
    const allNodes = appState.allNodes || [];
    const nodeIdsSet = new Set(allNodes.map(n => n.id));

    // Селекторы для чекбоксов бандла и списков зависимостей в правой панели
    const itemSelectors = [
        '#list-imports .dep-list-item',
        '#list-dependents .dep-list-item',
        '.bundle-list-item',
        '[data-dep-path]'
    ];
    const domItems = document.querySelectorAll(itemSelectors.join(', '));

    const resolveToFullId = (rawText) => {
        if (!rawText) return null;
        if (nodeIdsSet.has(rawText)) return rawText;
        const found = allNodes.find(n => n.id.endsWith('/' + rawText) || n.name === rawText || n.label === rawText);
        return found ? found.id : null;
    };

    domItems.forEach(el => {
        const cb = el.querySelector('input[type="checkbox"], .dep-checkbox');
        if (cb && !cb.checked) return;

        const rawPath =
            el.getAttribute('data-path') ||
            el.getAttribute('data-dep-path') ||
            (cb && cb.value !== 'on' ? cb.value : null) ||
            (el.querySelector('.dep-text') ? el.querySelector('.dep-text').innerText.trim() : null);

        const resolvedId = resolveToFullId(rawPath);
        if (resolvedId && !files.includes(resolvedId)) {
            files.push(resolvedId);
        }
    });

    // Если в DOM чекбоксы еще не отрендерены, используем умный транзитивный бандл
    if (files.length === 1) {
        return computeNodeSmartBundle(rootNodeId, appState.maxDepth || 4);
    }

    return files;
}

/**
 * Асинхронно формирует AI-бандл корзины и копирует его в буфер обмена ОС.
 *
 * @async
 * @returns {Promise<void>}
 */
export async function exportBasketAI() {
    const files = getDeduplicatedBasketFiles();
    if (files.length === 0) return alert('Корзина пуста!');

    const btn = document.getElementById('btn-copy-basket-ai');
    if (!btn) return;

    btn.disabled = true;
    const oldText = btn.innerText;
    btn.innerText = '📡 Сборка дедуплицированного контекста...';

    try {
        const localText = buildClientSideBundleText(files, 'ai');
        if (localText !== null) {
            await navigator.clipboard.writeText(localText);
        } else {
            const response = await fetch('/api/export_ai', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files })
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            await navigator.clipboard.writeText(data.text);
        }

        btn.innerText = '✅ Скопировано в буфер!';
        btn.style.backgroundColor = '#27ae60';
        setTimeout(() => {
            btn.innerText = oldText;
            btn.style.backgroundColor = '#8e44ad';
            btn.disabled = false;
        }, 2000);
    } catch (err) {
        console.error('Ошибка сборки корзины:', err);
        alert('Ошибка сборки бандла.');
        btn.innerText = oldText;
        btn.disabled = false;
    }
}

/**
 * Инициирует браузерную выгрузку содержимого корзины единым текстовым файлом.
 *
 * @async
 * @returns {Promise<void>}
 */
export async function exportBasketTxt() {
    const files = getDeduplicatedBasketFiles();
    if (files.length === 0) return alert('Корзина пуста!');

    try {
        const localText = buildClientSideBundleText(files, 'txt');
        let blob;

        if (localText !== null) {
            blob = new Blob([localText], { type: 'text/plain;charset=utf-8' });
        } else {
            const response = await fetch('/api/export', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files, node: 'basket_bundle' })
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            blob = await response.blob();
        }

        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `basket_export_${new Date().toISOString().slice(0, 10)}.txt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
    } catch (err) {
        console.error('Ошибка экспорта корзины:', err);
        alert('Ошибка при скачивании.');
    }
}

/**
 * Копирует контекст одиночного узла и его отмеченных связей для AI.
 *
 * @async
 * @param {string} nodeId - Идентификатор узла.
 * @returns {Promise<void>}
 */
export async function copyToClipboardAI(nodeId) {
    const files = collectCheckedDependencies(nodeId);
    const btn = document.getElementById('btn-copy-ai');
    if (!btn) return;

    btn.disabled = true;
    const oldText = btn.innerText;
    btn.innerText = '📡 Сборка кода...';

    try {
        const localText = buildClientSideBundleText(files, 'ai');
        if (localText !== null) {
            await navigator.clipboard.writeText(localText);
        } else {
            const response = await fetch('/api/export_ai', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files, node: nodeId })
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            await navigator.clipboard.writeText(data.text);
        }

        btn.innerText = '✅ Скопировано в буфер!';
        btn.style.backgroundColor = '#27ae60';
        setTimeout(() => {
            btn.innerText = oldText;
            btn.style.backgroundColor = '#8e44ad';
            btn.disabled = false;
        }, 2000);
    } catch (err) {
        console.error('Ошибка буфера обмена:', err);
        alert('Ошибка при копировании.');
        btn.innerText = oldText;
        btn.disabled = false;
    }
}

/**
 * Инициирует скачивание отдельного файла либо файла со связями (Бандла) в формате TXT.
 *
 * @async
 * @param {string} nodeId - Идентификатор узла.
 * @param {'single'|'all'} mode - Режим выборки ('single' — только файл, 'all' — умный бандл).
 * @returns {Promise<void>}
 */
export async function downloadExport(nodeId, mode) {
    if (!nodeId) return;
    const files = mode === 'all' ? collectCheckedDependencies(nodeId) : [nodeId];

    try {
        const localText = buildClientSideBundleText(files, 'txt');
        let blob;

        if (localText !== null) {
            blob = new Blob([localText], { type: 'text/plain;charset=utf-8' });
        } else {
            const response = await fetch('/api/export', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ files, node: nodeId })
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            blob = await response.blob();
        }

        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `export_${nodeId.replace(/[^a-zA-Z0-9._-]/g, '_')}.txt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
    } catch (err) {
        console.error('Ошибка при экспорте:', err);
        alert('Ошибка при скачивании файла.');
    }
}