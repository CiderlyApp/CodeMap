/**
 * @fileoverview Контроллер UI правой панели инспектора.
 *
 * Координирует отображение списков прямых и обратных зависимостей, подсветку иконок пина,
 * а также предоставляет кнопки «📚 Весь проект» и «🗑️ Сбросить бандл».
 * Реэкспортирует публичные функции из подмодулей для полной обратной совместимости.
 *
 * @module inspectorController
 */

import { state } from './state.js';
import { renderGraph } from './canvas-controller.js';
import {
    getDeduplicatedBundleFileIds,
    resetBundleState,
    addAllProjectFilesToBundle
} from './bundle-engine.js';
import {
    fetchFileContent,
    buildFormattedAIContext,
    buildEntireProjectAIContext
} from './context-formatter.js';
import { updateMetricsView } from './inspector-metrics-view.js';

export {
    getDeduplicatedBundleFileIds,
    resetBundleState,
    addAllProjectFilesToBundle,
    fetchFileContent,
    buildFormattedAIContext,
    buildEntireProjectAIContext,
    updateMetricsView
};

/**
 * Синхронизирует визуальную подсветку всех иконок пина (в шапке инспектора и в левом дереве файлов).
 *
 * @returns {void}
 */
export function syncPinIconsHighlight() {
    const pinnedSet = state.customContextFiles || new Set();

    // 1. Кнопка пина в правой панели инспектора
    const inspectorPinBtn = document.getElementById('btn-toggle-custom-context');
    if (inspectorPinBtn) {
        const isCurrentPinned = Boolean(state.selectedFileId && pinnedSet.has(state.selectedFileId));
        inspectorPinBtn.classList.toggle('active', isCurrentPinned);
        inspectorPinBtn.classList.toggle('pin-active', isCurrentPinned);
        inspectorPinBtn.setAttribute('aria-pressed', isCurrentPinned ? 'true' : 'false');
        inspectorPinBtn.style.backgroundColor = isCurrentPinned ? 'rgba(168, 85, 247, 0.25)' : '';
        inspectorPinBtn.style.borderColor = isCurrentPinned ? '#a855f7' : '';
        inspectorPinBtn.style.color = isCurrentPinned ? '#e9d5ff' : '';
        inspectorPinBtn.style.boxShadow = isCurrentPinned ? '0 0 10px rgba(168, 85, 247, 0.45)' : '';
    }

    // 2. Строки и иконки пинов в левом дереве файлов
    document.querySelectorAll('.tree-file').forEach(row => {
        const fId = row.dataset.fileId;
        const isPinned = Boolean(fId && pinnedSet.has(fId));
        row.classList.toggle('pinned-to-context', isPinned);
        row.style.background = isPinned ? 'rgba(168, 85, 247, 0.14)' : '';
        row.style.borderLeft = isPinned ? '3px solid #a855f7' : '';

        const pinBtn = row.querySelector('.btn-tree-pin');
        if (pinBtn) {
            pinBtn.classList.toggle('active', isPinned);
            pinBtn.innerHTML = '📌';
            pinBtn.style.opacity = isPinned ? '1' : '';
            pinBtn.style.background = isPinned ? 'rgba(168, 85, 247, 0.28)' : '';
            pinBtn.style.border = isPinned ? '1px solid #a855f7' : '';
            pinBtn.style.borderRadius = '6px';
            pinBtn.style.boxShadow = isPinned ? '0 0 8px rgba(168, 85, 247, 0.55)' : '';
        }
    });
}

/**
 * Монтирует дополнительную панель действий бандла:
 * - «📚 Весь проект» (добавляет все файлы проекта в бандл и копирует их в буфер)
 * - «🗑️ Сбросить бандл» (очищает все пины и исключения для сборки с нуля)
 *
 * @returns {void}
 */
export function ensureBundleQuickActionsBar() {
    if (document.getElementById('bundle-extra-actions-bar')) return;

    const btnBundle = document.getElementById('btn-copy-bundle');
    if (!btnBundle || !btnBundle.parentElement) return;

    const parentRow = btnBundle.parentElement;
    const actionsBar = document.createElement('div');
    actionsBar.id = 'bundle-extra-actions-bar';
    actionsBar.style.cssText = 'display: flex; gap: 6px; margin-top: 8px; width: 100%;';

    actionsBar.innerHTML = `
        <button id="btn-copy-entire-project" type="button" title="Добавить в бандл и скопировать все файлы проекта"
            style="flex: 1; height: 30px; padding: 0 10px; border-radius: 6px; border: 1px solid rgba(56, 189, 248, 0.35); background: rgba(56, 189, 248, 0.12); color: #38bdf8; font-size: 11.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px; transition: all 0.15s;">
            <span>📚</span> Весь проект
        </button>
        <button id="btn-reset-bundle" type="button" title="Очистить все закрепленные файлы (PIN) и сбросить исключения бандла"
            style="flex: 1; height: 30px; padding: 0 10px; border-radius: 6px; border: 1px solid rgba(244, 63, 94, 0.35); background: rgba(244, 63, 94, 0.12); color: #fb7185; font-size: 11.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px; transition: all 0.15s;">
            <span>🗑️</span> Сбросить бандл
        </button>
    `;

    parentRow.insertAdjacentElement('afterend', actionsBar);

    const btnCopyProject = document.getElementById('btn-copy-entire-project');
    const btnResetBundle = document.getElementById('btn-reset-bundle');

    if (btnCopyProject) {
        btnCopyProject.onclick = async () => {
            addAllProjectFilesToBundle();
            syncPinIconsHighlight();
            if (state.selectedFileId) openInspector(state.selectedFileId);
            renderGraph();

            const oldHtml = btnCopyProject.innerHTML;
            btnCopyProject.innerHTML = '⏳ Копирование...';
            try {
                const text = await buildEntireProjectAIContext();
                await navigator.clipboard.writeText(text);
                btnCopyProject.innerHTML = `✅ Скопировано (${state.projectFiles.length})!`;
            } catch (e) {
                console.error('Ошибка копирования всего проекта:', e);
                btnCopyProject.innerHTML = '❌ Ошибка';
            }
            setTimeout(() => { btnCopyProject.innerHTML = oldHtml; }, 2000);
        };
    }

    if (btnResetBundle) {
        btnResetBundle.onclick = () => {
            resetBundleState();
            syncPinIconsHighlight();
            if (state.selectedFileId) openInspector(state.selectedFileId);
            renderGraph();

            const oldHtml = btnResetBundle.innerHTML;
            btnResetBundle.innerHTML = '✨ Сброшено!';
            setTimeout(() => { btnResetBundle.innerHTML = oldHtml; }, 1200);
        };
    }
}

/**
 * Открывает и обновляет правую панель инспектора для выбранного файла.
 *
 * @param {string} fileId - Идентификатор выбранного файла.
 * @returns {void}
 */
export function openInspector(fileId) {
    const file = state.projectFiles.find(f => f.id === fileId);
    if (!file) return;

    ensureBundleQuickActionsBar();

    safeSetText('inspector-file-name', file.name);
    safeSetText('inspector-file-path', file.id);
    safeSetText('inspector-full-path', file.id);

    const tagsEl = document.getElementById('inspector-tags');
    if (tagsEl) {
        tagsEl.innerHTML = (file.tags || []).map(t => `<span class="badge">${t}</span>`).join('');
    }

    const banner = document.getElementById('inspector-refactor-banner');
    const desc = document.getElementById('inspector-refactor-desc');
    if (banner && desc) {
        if (file.lines >= state.thresholds.large) {
            banner.style.display = 'flex';
            desc.innerText = `Файл содержит ${file.lines} строк кода (порог: ${state.thresholds.large}). Рекомендуется рефакторинг.`;
        } else {
            banner.style.display = 'none';
        }
    }

    // 1. Входящие зависимости (Импортирует) — включены по умолчанию (✅)
    const directDeps = (file.dependencies || []).filter(
        d => !state.activeEdgeTypes || state.activeEdgeTypes.has(d.type || 'import')
    );
    safeSetText('inspector-imports-count', directDeps.length.toString());
    const importsList = document.getElementById('inspector-imports-list');
    if (importsList) {
        importsList.innerHTML = directDeps.map(d => {
            const isExcluded = state.excludedContextFiles.has(d.target);
            return `
                <div class="dep-row-item ${isExcluded ? 'excluded-from-context' : ''}" data-target="${d.target}" title="Включить/исключить из бандла">
                    <span class="dep-status-icon">${isExcluded ? '❌' : '✅'}</span>
                    <span style="flex:1;">${d.target.split('/').pop()}</span>
                    <span style="font-size:10px; color:#64748b;">${d.type}</span>
                </div>
            `;
        }).join('') || '<div style="color:#64748b;font-size:11px;">Нет прямых импортов</div>';

        importsList.querySelectorAll('.dep-row-item').forEach(it => {
            it.onclick = (e) => {
                e.stopPropagation();
                toggleContextExclusion(it.dataset.target);
            };
        });
    }

    // 2. Обратные зависимости (Используется в) — включены по умолчанию (✅)
    const importedBy = state.projectFiles.filter(o =>
        (o.dependencies || []).some(
            d => d.target === file.id && (!state.activeEdgeTypes || state.activeEdgeTypes.has(d.type || 'import'))
        )
    );
    safeSetText('inspector-imported-by-count', importedBy.length.toString());
    const importedByList = document.getElementById('inspector-imported-by-list');
    if (importedByList) {
        importedByList.innerHTML = importedBy.map(o => {
            const isExcluded = state.excludedContextFiles.has(o.id);
            return `
                <div class="dep-row-item ${isExcluded ? 'excluded-from-context' : ''}" data-target="${o.id}" title="Включить/исключить из бандла">
                    <span class="dep-status-icon">${isExcluded ? '❌' : '✅'}</span>
                    <span style="flex:1;">${o.name}</span>
                    <span style="font-size:10px; color:#64748b;">used-by</span>
                </div>
            `;
        }).join('') || '<div style="color:#64748b;font-size:11px;">Не используется другими файлами</div>';

        importedByList.querySelectorAll('.dep-row-item').forEach(it => {
            it.onclick = (e) => {
                e.stopPropagation();
                toggleContextExclusion(it.dataset.target);
            };
        });
    }

    renderBundleCompositionList();
    renderCustomContextList();
    syncPinIconsHighlight();
    updateMetricsView(fileId);

    // Статистика и суммарные строки реального состава Bundle
    const allBundleIds = getDeduplicatedBundleFileIds(fileId, false);
    const fileMap = new Map(state.projectFiles.map(p => [p.id, p]));

    safeSetText('active-deps-count', allBundleIds.length.toString());
    safeSetText('inspector-stat-direct', directDeps.length.toString());
    safeSetText('inspector-stat-reverse', importedBy.length.toString());
    safeSetText('inspector-stat-bundle', allBundleIds.length.toString());
    safeSetText('inspector-stat-lines', file.lines.toString());

    const totalBundleLines = allBundleIds.reduce((sum, id) => {
        const f = fileMap.get(id);
        return sum + (f ? f.lines : 0);
    }, 0);
    safeSetText('bundle-total-lines-label', totalBundleLines.toLocaleString());
}

/**
 * Отрисовывает список файлов, вошедших в транзитивный Bundle.
 *
 * @returns {void}
 */
export function renderBundleCompositionList() {
    const list = document.getElementById('inspector-bundle-list');
    if (!list || !state.selectedFileId) return;

    const bundleIds = getDeduplicatedBundleFileIds(state.selectedFileId, false);
    safeSetText('inspector-bundle-count', bundleIds.length.toString());

    const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));

    list.innerHTML = bundleIds.map(fId => {
        const fileObj = fileMap.get(fId);
        const name = fileObj ? fileObj.name : fId.split('/').pop();
        const isRoot = fId === state.selectedFileId;
        const isCustom = state.customContextFiles.has(fId);

        let badge = 'dep';
        if (isRoot) badge = 'root';
        else if (isCustom) badge = 'pinned';

        return `
            <div class="dep-row-item" data-bundle-target="${fId}" title="Кликните для исключения/включения файла">
                <span class="dep-status-icon">✅</span>
                <span style="flex:1;" title="${fId}">${name}</span>
                <span class="bundle-role-tag role-${badge}">${badge}</span>
            </div>
        `;
    }).join('') || '<div style="color:#64748b;font-size:11px;">Бандл пуст</div>';

    list.querySelectorAll('.dep-row-item').forEach(it => {
        it.onclick = (e) => {
            e.stopPropagation();
            toggleContextExclusion(it.dataset.bundleTarget);
        };
    });
}

/**
 * Отрисовывает список вручную закрепленных (PINNED) файлов.
 *
 * @returns {void}
 */
export function renderCustomContextList() {
    const list = document.getElementById('inspector-custom-context-list');
    safeSetText('inspector-custom-context-count', state.customContextFiles.size.toString());
    syncPinIconsHighlight();

    if (!list) return;

    if (state.customContextFiles.size === 0) {
        list.innerHTML = '<div style="color:#64748b;font-size:11px;">Нет файлов, добавленных вручную</div>';
        return;
    }

    list.innerHTML = Array.from(state.customContextFiles).map(fId => {
        const file = state.projectFiles.find(f => f.id === fId);
        const name = file ? file.name : fId.split('/').pop();
        return `
            <div class="dep-row-item" data-id="${fId}">
                <span class="dep-status-icon">📌</span>
                <span style="flex:1;" title="${fId}">${name}</span>
                <button class="btn-remove-custom-file" data-remove="${fId}" title="Убрать из бандла">✕</button>
            </div>
        `;
    }).join('');

    list.querySelectorAll('.btn-remove-custom-file').forEach(btn => {
        btn.onclick = (e) => {
            e.stopPropagation();
            toggleCustomContextFile(btn.dataset.remove);
        };
    });
}

/**
 * Переключает закрепление (PIN) файла в пользовательском контексте и обновляет подсветку.
 *
 * @param {string} fileId - Идентификатор файла.
 * @returns {void}
 */
export function toggleCustomContextFile(fileId) {
    if (!fileId) return;

    if (state.customContextFiles.has(fileId)) {
        state.customContextFiles.delete(fileId);
    } else {
        state.customContextFiles.add(fileId);
        state.excludedContextFiles.delete(fileId);
    }

    syncPinIconsHighlight();
    if (state.selectedFileId) openInspector(state.selectedFileId);
    renderGraph();
}

/**
 * Очищает все закрепленные вручную файлы и пользовательские исключения.
 *
 * @returns {void}
 */
export function clearCustomContext() {
    resetBundleState();
    syncPinIconsHighlight();
    if (state.selectedFileId) openInspector(state.selectedFileId);
    renderGraph();
}

/**
 * Переключает исключение файла из расчета Bundle.
 *
 * @param {string} fileId - Идентификатор файла.
 * @returns {void}
 */
export function toggleContextExclusion(fileId) {
    if (state.excludedContextFiles.has(fileId)) {
        state.excludedContextFiles.delete(fileId);
    } else {
        state.excludedContextFiles.add(fileId);
        state.customContextFiles.delete(fileId);
    }
    syncPinIconsHighlight();
    if (state.selectedFileId) openInspector(state.selectedFileId);
    renderGraph();
}

export function initCodeViewerTabs() {
    const tabDeps = document.getElementById('tab-btn-deps');
    const tabMetrics = document.getElementById('tab-btn-metrics');
    const tabCode = document.getElementById('tab-btn-code');

    const viewDeps = document.getElementById('inspector-deps-view');
    const viewMetrics = document.getElementById('inspector-metrics-view');
    const viewCode = document.getElementById('inspector-code-view');

    const resetTabs = () => {
        [tabDeps, tabMetrics, tabCode].forEach(t => t && t.classList.remove('active'));
        if (viewDeps) viewDeps.style.display = 'none';
        if (viewMetrics) viewMetrics.style.display = 'none';
        if (viewCode) viewCode.style.display = 'none';
    };

    if (tabDeps) {
        tabDeps.onclick = () => {
            resetTabs();
            tabDeps.classList.add('active');
            if (viewDeps) viewDeps.style.display = 'flex';
        };
    }

    if (tabMetrics) {
        tabMetrics.onclick = () => {
            resetTabs();
            tabMetrics.classList.add('active');
            if (viewMetrics) viewMetrics.style.display = 'flex';
            if (state.selectedFileId) updateMetricsView(state.selectedFileId);
        };
    }

    if (tabCode) {
        tabCode.onclick = async () => {
            resetTabs();
            tabCode.classList.add('active');
            if (viewCode) viewCode.style.display = 'flex';
            const file = state.projectFiles.find(f => f.id === state.selectedFileId);
            const contentEl = document.getElementById('code-viewer-content');
            if (contentEl && file) {
                contentEl.innerText = await fetchFileContent(file);
            }
        };
    }
}

export function initAICopyButtons() {
    const btnOnly = document.getElementById('btn-copy-file-only');
    const btnBundle = document.getElementById('btn-copy-bundle');
    const btnPin = document.getElementById('btn-toggle-custom-context');
    const btnClear = document.getElementById('btn-clear-custom-context');

    ensureBundleQuickActionsBar();

    if (btnOnly) {
        btnOnly.onclick = async () => {
            if (!state.selectedFileId) return;
            const text = await buildFormattedAIContext(state.selectedFileId, true);
            await navigator.clipboard.writeText(text);
            btnOnly.innerText = '✅ Скопировано!';
            setTimeout(() => { btnOnly.innerText = '📄 Только файл'; }, 2000);
        };
    }

    if (btnBundle) {
        btnBundle.onclick = async () => {
            if (!state.selectedFileId) return;
            const text = await buildFormattedAIContext(state.selectedFileId, false);
            await navigator.clipboard.writeText(text);
            btnBundle.innerText = '✅ Скопирован бандл!';
            setTimeout(() => {
                const currentCount = getDeduplicatedBundleFileIds(state.selectedFileId, false).length;
                btnBundle.innerHTML = `<span>📦</span> Бандл (<span id="active-deps-count">${currentCount}</span>)`;
            }, 2000);
        };
    }

    if (btnPin) {
        btnPin.onclick = () => {
            if (!state.selectedFileId) return;
            toggleCustomContextFile(state.selectedFileId);
        };
    }

    if (btnClear) {
        btnClear.onclick = () => clearCustomContext();
    }
}

export function initDrawer() {
    const drawer = document.getElementById('right-sidebar');
    const toggleBtn = document.getElementById('btn-toggle-drawer');
    if (!drawer || !toggleBtn) return;

    toggleBtn.onclick = (e) => {
        e.stopPropagation();
        state.isDrawerOpen = !state.isDrawerOpen;
        drawer.classList.toggle('collapsed', !state.isDrawerOpen);
    };
}

export function ensureDrawerOpen() {
    const drawer = document.getElementById('right-sidebar');
    if (drawer && !state.isDrawerOpen) {
        state.isDrawerOpen = true;
        drawer.classList.remove('collapsed');
    }
}

function safeSetText(elementId, text) {
    const el = document.getElementById(elementId);
    if (el) el.innerText = text;
}