/**
 * @fileoverview Единый контроллер инспектора, метрик и сборки Bundle для LLM.
 *
 * Правило сборки Bundle:
 * выбранный файл (если задан) + закреплённые вручную файлы + ВСЕ их прямые транзитивные
 * зависимости (Downstream). Обратные связи («Используется в») автоматически НЕ подтягиваются.
 *
 * @module inspectorController
 */

import { state } from './state.js';
import { renderGraph } from './canvas-controller.js';
import { computeGraphMetrics } from './graph-engine.js';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function collectForwardBundleIds(rootFileId, respectExclusions = true) {
    const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));
    const visited = new Set();
    const queue = [];

    const enqueue = (id) => {
        if (!id || !fileMap.has(id) || visited.has(id)) return;
        if (respectExclusions && state.excludedContextFiles.has(id)) return;
        visited.add(id);
        queue.push(id);
    };

    const hasRoot = Boolean(rootFileId && fileMap.has(rootFileId));
    if (hasRoot) enqueue(rootFileId);

    (state.customContextFiles || new Set()).forEach(id => enqueue(id));

    while (queue.length > 0) {
        const currId = queue.shift();
        const currFile = fileMap.get(currId);
        if (!currFile) continue;

        (currFile.dependencies || []).forEach(dep => {
            const edgeType = dep.type || 'import';
            if (state.activeEdgeTypes && !state.activeEdgeTypes.has(edgeType)) return;
            enqueue(dep.target);
        });
    }

    const result = Array.from(visited);
    if (hasRoot) {
        const rootIndex = result.indexOf(rootFileId);
        if (rootIndex > 0) {
            result.splice(rootIndex, 1);
            result.unshift(rootFileId);
        }
    }

    return result;
}

/**
 * Возвращает дедуплицированный список файлов бандла (файл + pinned + все прямые зависимости).
 *
 * @param {string|null} rootFileId - ID выбранного файла (или null).
 * @param {boolean} [onlySingle=false] - Вернуть только сам выбранный файл.
 * @returns {string[]}
 */
export function getDeduplicatedBundleFileIds(rootFileId, onlySingle = false) {
    const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));
    const hasRoot = Boolean(rootFileId && fileMap.has(rootFileId));

    if (onlySingle) {
        if (!hasRoot) return [];
        return state.excludedContextFiles.has(rootFileId) ? [] : [rootFileId];
    }

    return collectForwardBundleIds(rootFileId, true);
}

function syncTreePinIndicators() {
    const pinnedSet = state.customContextFiles || new Set();
    document.querySelectorAll('#project-tree-view .tree-file').forEach(item => {
        const fId = item.dataset.fileId;
        const isPinned = Boolean(fId && pinnedSet.has(fId));
        item.classList.toggle('pinned-to-context', isPinned);
        item.style.background = isPinned ? 'rgba(168, 85, 247, 0.14)' : '';
        item.style.borderLeft = isPinned ? '3px solid #a855f7' : '';

        const pinBtn = item.querySelector('.btn-tree-pin');
        if (pinBtn) {
            pinBtn.classList.toggle('active', isPinned);
            pinBtn.innerHTML = '📌';
            pinBtn.style.opacity = isPinned ? '1' : '';
            pinBtn.style.background = isPinned ? 'rgba(168, 85, 247, 0.28)' : '';
            pinBtn.style.border = isPinned ? '1px solid #a855f7' : '';
            pinBtn.style.borderRadius = '6px';
            pinBtn.style.boxShadow = isPinned ? '0 0 8px rgba(168, 85, 247, 0.55)' : '';
            pinBtn.style.transform = isPinned ? 'scale(1.08)' : '';
        }
    });
}

export function openInspector(fileId) {
    const file = state.projectFiles.find(f => f.id === fileId);

    if (!file) {
        renderBundleCompositionList();
        renderCustomContextList();
        const bundleIds = getDeduplicatedBundleFileIds(null, false);
        safeSetText('active-deps-count', bundleIds.length.toString());
        const totalBundleLines = bundleIds.reduce((sum, id) => {
            const f = state.projectFiles.find(p => p.id === id);
            return sum + (f ? f.lines : 0);
        }, 0);
        safeSetText('bundle-total-lines-label', totalBundleLines.toLocaleString());
        return;
    }

    safeSetText('inspector-file-name', file.name);
    safeSetText('inspector-file-path', file.id);
    safeSetText('inspector-full-path', file.id);

    const tagsEl = document.getElementById('inspector-tags');
    if (tagsEl) {
        tagsEl.innerHTML = (file.tags || []).map(t => `<span class="badge">${escapeHtml(t)}</span>`).join('');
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

    // Прямые импорты
    const directDeps = file.dependencies || [];
    safeSetText('inspector-imports-count', directDeps.length.toString());
    const importsList = document.getElementById('inspector-imports-list');
    if (importsList) {
        importsList.innerHTML = directDeps.map(d => {
            const isExcluded = state.excludedContextFiles.has(d.target);
            const targetName = d.target.split('/').pop();
            return `
                <div class="dep-row-item ${isExcluded ? 'excluded-from-context' : ''}" data-target="${escapeHtml(d.target)}" title="Включить/исключить из бандла">
                    <span class="dep-status-icon">${isExcluded ? '❌' : '✅'}</span>
                    <span style="flex:1;">${escapeHtml(targetName)}</span>
                    <span style="font-size:10px; color:#64748b;">${escapeHtml(d.type || 'import')}</span>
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

    // Обратные зависимости (информативно; клик закрепляет вручную)
    const importedBy = state.projectFiles.filter(o => (o.dependencies || []).some(d => d.target === file.id));
    safeSetText('inspector-imported-by-count', importedBy.length.toString());
    const importedByList = document.getElementById('inspector-imported-by-list');
    if (importedByList) {
        importedByList.innerHTML = importedBy.map(o => {
            const isPinned = state.customContextFiles.has(o.id);
            return `
                <div class="dep-row-item ${isPinned ? 'pinned-to-context' : ''}" data-target="${escapeHtml(o.id)}" title="Закрепить/убрать файл из бандла">
                    <span class="dep-status-icon">${isPinned ? '📌' : '↗'}</span>
                    <span style="flex:1;">${escapeHtml(o.name)}</span>
                    <span style="font-size:10px; color:#64748b;">used-by</span>
                </div>
            `;
        }).join('') || '<div style="color:#64748b;font-size:11px;">Не используется другими файлами</div>';

        importedByList.querySelectorAll('.dep-row-item').forEach(it => {
            it.onclick = (e) => {
                e.stopPropagation();
                toggleCustomContextFile(it.dataset.target);
            };
        });
    }

    renderBundleCompositionList();
    renderCustomContextList();
    updateMetricsView(fileId);

    const allBundleIds = getDeduplicatedBundleFileIds(fileId, false);
    safeSetText('active-deps-count', allBundleIds.length.toString());
    safeSetText('inspector-stat-direct', directDeps.length.toString());
    safeSetText('inspector-stat-reverse', importedBy.length.toString());
    safeSetText('inspector-stat-bundle', allBundleIds.length.toString());
    safeSetText('inspector-stat-lines', file.lines.toString());

    const totalBundleLines = allBundleIds.reduce((sum, id) => {
        const f = state.projectFiles.find(p => p.id === id);
        return sum + (f ? f.lines : 0);
    }, 0);
    safeSetText('bundle-total-lines-label', totalBundleLines.toLocaleString());
}

export function renderBundleCompositionList() {
    const list = document.getElementById('inspector-bundle-list');
    if (!list) return;

    const activeBundleIds = getDeduplicatedBundleFileIds(state.selectedFileId, false);
    const candidateBundleIds = collectForwardBundleIds(state.selectedFileId, false);
    safeSetText('inspector-bundle-count', activeBundleIds.length.toString());

    const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));

    list.innerHTML = candidateBundleIds.map(fId => {
        const fileObj = fileMap.get(fId);
        const name = fileObj ? fileObj.name : fId.split('/').pop();
        const isRoot = fId === state.selectedFileId;
        const isCustom = state.customContextFiles.has(fId);
        const isExcluded = state.excludedContextFiles.has(fId);

        let badge = 'dep';
        if (isRoot) badge = 'root';
        else if (isCustom) badge = 'pinned';

        return `
            <div class="dep-row-item ${isExcluded ? 'excluded-from-context' : ''}" data-bundle-target="${escapeHtml(fId)}" title="Кликните для исключения/возврата файла">
                <span class="dep-status-icon">${isExcluded ? '❌' : '✅'}</span>
                <span style="flex:1;" title="${escapeHtml(fId)}">${escapeHtml(name)}</span>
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

export function renderCustomContextList() {
    const list = document.getElementById('inspector-custom-context-list');
    safeSetText('inspector-custom-context-count', state.customContextFiles.size.toString());

    const pinBtn = document.getElementById('btn-toggle-custom-context');
    if (pinBtn && state.selectedFileId) {
        const isPinned = state.customContextFiles.has(state.selectedFileId);
        pinBtn.classList.toggle('active', isPinned);
    }

    if (!list) return;

    if (state.customContextFiles.size === 0) {
        list.innerHTML = '<div style="color:#64748b;font-size:11px;">Нет файлов, добавленных вручную</div>';
        return;
    }

    list.innerHTML = Array.from(state.customContextFiles).map(fId => {
        const file = state.projectFiles.find(f => f.id === fId);
        const name = file ? file.name : fId.split('/').pop();
        return `
            <div class="dep-row-item" data-id="${escapeHtml(fId)}">
                <span class="dep-status-icon">📌</span>
                <span style="flex:1;" title="${escapeHtml(fId)}">${escapeHtml(name)}</span>
                <button class="btn-remove-custom-file" data-remove="${escapeHtml(fId)}" title="Убрать из бандла">✕</button>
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

export function updateMetricsView(fileId) {
    const container = document.getElementById('inspector-metrics-view');
    if (!container) return;

    const metrics = computeGraphMetrics(state.projectFiles, state.activeEdgeTypes);
    const inDeg = metrics.inDegreeMap.get(fileId) || 0;
    const outDeg = metrics.outDegreeMap.get(fileId) || 0;

    const cycleComp = metrics.cycles.find(comp => comp.includes(fileId));
    const isCyclic = Boolean(cycleComp);

    const file = state.projectFiles.find(f => f.id === fileId);
    let crossModuleOutgoing = 0;
    if (file) {
        const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));
        (file.dependencies || []).forEach(d => {
            if (state.activeEdgeTypes && !state.activeEdgeTypes.has(d.type || 'import')) return;
            const tgt = fileMap.get(d.target);
            if (tgt && tgt.folder !== file.folder) crossModuleOutgoing++;
        });
    }

    container.innerHTML = `
        <div class="metric-card-group">
            <div class="group-title">Метрики выбранного файла</div>
            <div class="stat-metric-row">
                <span>In-degree (используется в файлах)</span>
                <strong>${inDeg}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Out-degree (зависит от файлов)</span>
                <strong>${outDeg}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Межмодульных исходящих связей</span>
                <strong>${crossModuleOutgoing}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Участие в циклических зависимостях</span>
                <strong style="color: ${isCyclic ? 'var(--warn-critical)' : '#10b981'};">
                    ${isCyclic ? `Да (${cycleComp.length} файлов в цикле)` : 'Нет'}
                </strong>
            </div>
            ${isCyclic ? `
                <div class="cycle-members-box">
                    <span class="field-hint">Файлы петли зависимостей:</span>
                    <ul class="cycle-file-list">
                        ${cycleComp.map(cId => `<li><code>${escapeHtml(cId.split('/').pop())}</code></li>`).join('')}
                    </ul>
                </div>
            ` : ''}
        </div>

        <div class="metric-card-group" style="margin-top: 14px;">
            <div class="group-title">Общесистемные метрики проекта</div>
            <div class="stat-metric-row">
                <span>Всего файлов / связей</span>
                <strong>${metrics.totalFiles} / ${metrics.totalEdges}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Плотность графа связей</span>
                <strong>${(metrics.density * 100).toFixed(2)}%</strong>
            </div>
            <div class="stat-metric-row">
                <span>Межмодульных связей</span>
                <strong>${metrics.crossModuleEdgesCount}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Изолированных файлов (сирот)</span>
                <strong>${metrics.isolatedFiles.length}</strong>
            </div>
            <div class="stat-metric-row">
                <span>Всего архитектурных циклов (SCC)</span>
                <strong>${metrics.cycles.length}</strong>
            </div>
        </div>
    `;
}

export function toggleCustomContextFile(fileId) {
    if (!fileId) return;

    if (state.customContextFiles.has(fileId)) {
        state.customContextFiles.delete(fileId);
    } else {
        state.customContextFiles.add(fileId);
        state.excludedContextFiles.delete(fileId);
    }

    syncTreePinIndicators();
    openInspector(state.selectedFileId);
    renderGraph();
}

export function clearCustomContext() {
    state.customContextFiles.clear();
    syncTreePinIndicators();
    openInspector(state.selectedFileId);
    renderGraph();
}

export function selectAllFilesToBundle() {
    state.excludedContextFiles.clear();
    state.projectFiles.forEach(file => {
        state.customContextFiles.add(file.id);
    });
    syncTreePinIndicators();
    openInspector(state.selectedFileId);
    renderGraph();
}

export function resetBundle() {
    state.customContextFiles.clear();
    state.excludedContextFiles.clear();
    syncTreePinIndicators();
    openInspector(state.selectedFileId);
    renderGraph();
}

export function toggleContextExclusion(fileId) {
    if (!fileId) return;
    if (state.excludedContextFiles.has(fileId)) {
        state.excludedContextFiles.delete(fileId);
    } else {
        state.excludedContextFiles.add(fileId);
    }
    openInspector(state.selectedFileId);
    renderGraph();
}

function extractFileFromXml(raw) {
    const startTagMatch = raw.match(/<file[^>]*>/);
    if (!startTagMatch) return raw;
    const contentStart = startTagMatch.index + startTagMatch[0].length;
    const contentEnd = raw.lastIndexOf('</file>');
    if (contentEnd === -1 || contentEnd < contentStart) return raw;
    return raw.slice(contentStart, contentEnd).replace(/^\r?\n/, '').replace(/\r?\n$/, '');
}

async function fetchMissingFilesBatch(fileIds) {
    const result = new Map();
    if (fileIds.length === 0) return result;

    try {
        const resp = await fetch('/api/export_ai', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: fileIds })
        });
        if (resp.ok) {
            const data = await resp.json();
            if (data.files && typeof data.files === 'object') {
                Object.entries(data.files).forEach(([id, content]) => {
                    result.set(id, content);
                });
                return result;
            }
            if (fileIds.length === 1 && typeof data.text === 'string') {
                result.set(fileIds[0], extractFileFromXml(data.text));
                return result;
            }
        }
    } catch (e) {
        console.warn('Серверный код недоступен:', e);
    }

    return result;
}

export async function fetchFileContent(file) {
    if (file.content) return file.content;
    const batch = await fetchMissingFilesBatch([file.id]);
    if (batch.has(file.id)) return batch.get(file.id);
    return `// Файл: ${file.name}\n// Путь: ${file.id}\n// Строк: ${file.lines}`;
}

export async function buildFormattedAIContext(rootFileId, onlySingle = false) {
    const fileMap = new Map(state.projectFiles.map(f => [f.id, f]));
    const targetIds = getDeduplicatedBundleFileIds(rootFileId, onlySingle);
    if (targetIds.length === 0) return '';

    const missingIds = targetIds.filter(id => {
        const f = fileMap.get(id);
        return f && !f.content;
    });

    const fetchedMap = await fetchMissingFilesBatch(missingIds);
    const root = rootFileId ? fileMap.get(rootFileId) : null;
    const output = [];

    if (targetIds.length > 1) {
        output.push(`// ========================================================`);
        output.push(`// CONTEXT BUNDLE FOR: ${root ? root.name : 'pinned selection'}`);
        output.push(`// TOTAL UNIQUE FILES (TRANSITIVE): ${targetIds.length}`);
        output.push(`// ========================================================\n`);
    }

    for (const fId of targetIds) {
        const fileObj = fileMap.get(fId);
        if (!fileObj) continue;

        let content = fileObj.content || fetchedMap.get(fId);
        if (content === undefined) {
            content = await fetchFileContent(fileObj);
        }

        output.push(`// ========================================================`);
        output.push(`// FILE: ${fileObj.id}`);
        output.push(`// ========================================================`);
        output.push(String(content).trimEnd());
        output.push('\n');
    }

    return output.join('\n');
}

export function initCodeViewerTabs() {
    const tabDeps = document.getElementById('tab-btn-deps');
    const tabMetrics = document.getElementById('tab-btn-metrics');
    const tabCode = document.getElementById('tab-btn-code');

    const viewDeps = document.getElementById('inspector-deps-view');
    const viewMetrics = document.getElementById('inspector-metrics-view');
    const viewCode = document.getElementById('inspector-code-view');
    const btnCopyRaw = document.getElementById('btn-copy-raw-code');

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
            const nameEl = document.getElementById('code-viewer-filename');
            if (nameEl && file) nameEl.innerText = file.id;
            if (contentEl && file) {
                contentEl.innerText = await fetchFileContent(file);
            }
        };
    }

    if (btnCopyRaw) {
        btnCopyRaw.onclick = async () => {
            const contentEl = document.getElementById('code-viewer-content');
            if (!contentEl) return;
            try {
                await navigator.clipboard.writeText(contentEl.innerText);
                btnCopyRaw.innerText = '✅ Скопировано!';
            } catch (e) {
                console.error('Ошибка буфера обмена:', e);
                btnCopyRaw.innerText = '⚠️ Ошибка';
            }
            setTimeout(() => { btnCopyRaw.innerText = 'Скопировать весь код'; }, 2000);
        };
    }
}

export function initAICopyButtons() {
    const btnOnly = document.getElementById('btn-copy-file-only');
    const btnBundle = document.getElementById('btn-copy-bundle');
    const btnPin = document.getElementById('btn-toggle-custom-context');
    const btnClear = document.getElementById('btn-clear-custom-context');
    const btnSelectAll = document.getElementById('btn-bundle-select-all');
    const btnResetBundle = document.getElementById('btn-bundle-reset');

    if (btnOnly) {
        btnOnly.onclick = async () => {
            if (!state.selectedFileId) return;
            const text = await buildFormattedAIContext(state.selectedFileId, true);
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                btnOnly.innerText = '✅ Скопировано!';
            } catch (e) {
                console.error('Ошибка буфера обмена:', e);
                btnOnly.innerText = '⚠️ Ошибка копирования';
            }
            setTimeout(() => { btnOnly.innerText = '📄 Только файл'; }, 2000);
        };
    }

    if (btnBundle) {
        btnBundle.onclick = async () => {
            if (!state.selectedFileId && state.customContextFiles.size === 0) return;
            const text = await buildFormattedAIContext(state.selectedFileId, false);
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                btnBundle.innerText = '✅ Скопирован бандл!';
            } catch (e) {
                console.error('Ошибка буфера обмена:', e);
                btnBundle.innerText = '⚠️ Ошибка копирования';
            }
            setTimeout(() => {
                const liveCount = getDeduplicatedBundleFileIds(state.selectedFileId, false).length;
                btnBundle.innerHTML = `<span>📦</span> Бандл (<span id="active-deps-count">${liveCount}</span>)`;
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

    if (btnSelectAll) {
        btnSelectAll.onclick = () => selectAllFilesToBundle();
    }

    if (btnResetBundle) {
        btnResetBundle.onclick = () => resetBundle();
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