/**
 * @fileoverview Алгоритмическое ядро формирования Bundle (контекста для LLM).
 *
 * Обеспечивает:
 * - Двунаправленный расчет достижимых файлов (Downstream импорты + Upstream «Используется в»)
 *   строго в пределах заданной глубины `layeredSettings.depth` без паразитных зигзагов.
 * - Добавление всех файлов проекта в бандл («Весь проект»).
 * - Полный сброс напиненных файлов и исключений («Сбросить бандл»).
 *
 * @module bundleEngine
 */

import { state } from './state.js';

/**
 * Вычисляет дедуплицированный список ID файлов, входящих в Bundle.
 *
 * По умолчанию включает:
 * 1. Выбранный корневой файл `rootFileId` (глубина 0).
 * 2. Прямые и транзитивные импорты (Downstream: `0 -> +1 -> ... -> +maxDepth`).
 * 3. Обратные зависимости «Используется в» (Upstream: `0 -> -1 -> ... -> -maxDepth`).
 * 4. Вручную закрепленные пользователем файлы (`state.customContextFiles`).
 *
 * @param {string|null} rootFileId - ID выбранного корневого файла (или null для режима «Весь проект»).
 * @param {boolean} [onlySingle=false] - Если true, возвращает только сам корневой файл без зависимостей.
 * @param {number} [customMaxDepth] - Опциональное переопределение глубины обхода.
 * @returns {string[]} Массив уникальных относительных путей файлов для Bundle.
 */
export function getDeduplicatedBundleFileIds(
    rootFileId,
    onlySingle = false,
    customMaxDepth = undefined
) {
    const projectFiles = state.projectFiles || [];
    const fileMap = new Map(projectFiles.map(f => [f.id, f]));
    const excludedSet = state.excludedContextFiles || new Set();
    const activeTypes = state.activeEdgeTypes || null;

    // Режим «Весь проект» (если корневой файл не передан и активен режим обзора)
    if (!rootFileId && state.isOverviewMode) {
        return projectFiles
            .map(f => f.id)
            .filter(id => !excludedSet.has(id));
    }

    if (!rootFileId || !fileMap.has(rootFileId)) {
        return [];
    }

    // Режим «Только файл»
    if (onlySingle) {
        return excludedSet.has(rootFileId) ? [] : [rootFileId];
    }

    const rawDepth = customMaxDepth !== undefined
        ? customMaxDepth
        : (state.layeredSettings && typeof state.layeredSettings.depth === 'number'
            ? state.layeredSettings.depth
            : 2);
    const maxDepth = Math.max(0, rawDepth);
    const direction = state.layeredSettings?.direction || 'both';

    // Строим списки смежности прямых (forward) и обратных (reverse) связей
    const forwardAdj = new Map();
    const reverseAdj = new Map();

    projectFiles.forEach(f => {
        forwardAdj.set(f.id, []);
        reverseAdj.set(f.id, []);
    });

    projectFiles.forEach(f => {
        (f.dependencies || []).forEach(dep => {
            if (!dep || !dep.target) return;
            const edgeType = dep.type || 'import';
            if (activeTypes && activeTypes.size > 0 && !activeTypes.has(edgeType)) {
                return;
            }
            if (fileMap.has(dep.target) && dep.target !== f.id) {
                forwardAdj.get(f.id).push(dep.target);
                reverseAdj.get(dep.target).push(f.id);
            }
        });
    });

    const visited = new Set();
    if (!excludedSet.has(rootFileId)) {
        visited.add(rootFileId);
    }

    // 1. Обход ВПЕРЕД по импортам (Downstream: от чего зависит файл)
    if (direction === 'both' || direction === 'downstream') {
        const downVisited = new Set([rootFileId]);
        const downQueue = [{ id: rootFileId, depth: 0 }];

        while (downQueue.length > 0) {
            const { id: currId, depth } = downQueue.shift();
            if (depth >= maxDepth) continue;

            for (const targetId of forwardAdj.get(currId) || []) {
                if (!excludedSet.has(targetId) && !downVisited.has(targetId)) {
                    downVisited.add(targetId);
                    visited.add(targetId);
                    downQueue.push({ id: targetId, depth: depth + 1 });
                }
            }
        }
    }

    // 2. Обход НАЗАД по обратным зависимостям (Upstream: «Используется в» — включено по умолчанию!)
    if (direction === 'both' || direction === 'upstream') {
        const upVisited = new Set([rootFileId]);
        const upQueue = [{ id: rootFileId, depth: 0 }];

        while (upQueue.length > 0) {
            const { id: currId, depth } = upQueue.shift();
            if (depth >= maxDepth) continue;

            for (const callerId of reverseAdj.get(currId) || []) {
                if (!excludedSet.has(callerId) && !upVisited.has(callerId)) {
                    upVisited.add(callerId);
                    visited.add(callerId);
                    upQueue.push({ id: callerId, depth: depth + 1 });
                }
            }
        }
    }

    // 3. Включаем вручную напиненные пользователем файлы (PINNED)
    const pinnedSet = state.customContextFiles || new Set();
    for (const pinnedId of pinnedSet) {
        if (fileMap.has(pinnedId) && !excludedSet.has(pinnedId)) {
            visited.add(pinnedId);
        }
    }

    const result = Array.from(visited);
    const rootIndex = result.indexOf(rootFileId);
    if (rootIndex > 0) {
        result.splice(rootIndex, 1);
        result.unshift(rootFileId);
    }

    return result;
}

/**
 * Сбрасывает состояние конструктора бандла: очищает все напиненные вручную файлы (`customContextFiles`)
 * и все пользовательские исключения (`excludedContextFiles`).
 *
 * @returns {void}
 */
export function resetBundleState() {
    state.customContextFiles.clear();
    state.excludedContextFiles.clear();
}

/**
 * Добавляет все файлы текущего проекта в пользовательский бандл (`customContextFiles`)
 * и снимает любые исключения.
 *
 * @returns {string[]} Массив ID всех файлов проекта.
 */
export function addAllProjectFilesToBundle() {
    state.excludedContextFiles.clear();
    const allIds = [];
    (state.projectFiles || []).forEach(file => {
        state.customContextFiles.add(file.id);
        allIds.push(file.id);
    });
    return allIds;
}