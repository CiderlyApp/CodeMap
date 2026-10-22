/**
 * @fileoverview Дерево файлов: отображение структуры каталогов, выбор узлов,
 * фильтрация сирот и мгновенная подсветка закрепленных (PINNED) файлов.
 * @module treeController
 */

import { state } from './state.js';
import { renderGraph, centerNode } from './canvas-controller.js';
import { openInspector, ensureDrawerOpen, toggleCustomContextFile } from './inspector-controller.js';

/**
 * Обновляет визуальное состояние иконок пина и строк в левом дереве файлов
 * без полной перестройки DOM-дерева (сохраняя текущую позицию прокрутки).
 *
 * @returns {void}
 */
export function updateTreePinStates() {
    const pinnedSet = state.customContextFiles || new Set();

    document.querySelectorAll('#project-tree-view .tree-file').forEach(item => {
        const fileId = item.dataset.fileId;
        const isPinned = Boolean(fileId && pinnedSet.has(fileId));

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

/**
 * Полностью инициализирует и отрисовывает левое дерево файлов по папкам.
 *
 * @returns {void}
 */
export function initTree() {
    const container = document.getElementById('project-tree-view');
    if (!container) return;
    container.innerHTML = '';

    const connectedNodeIds = new Set();
    state.projectFiles.forEach(f => {
        (f.dependencies || []).forEach(dep => {
            connectedNodeIds.add(f.id);
            connectedNodeIds.add(dep.target);
        });
    });

    const folders = new Map();
    state.projectFiles.forEach(f => {
        const isOrphan = !connectedNodeIds.has(f.id);
        if (state.orphanFilter === 'no-orphans' && isOrphan) return;
        if (state.orphanFilter === 'only-orphans' && !isOrphan) return;

        const folder = f.folder || 'root';
        if (!folders.has(folder)) folders.set(folder, []);
        folders.get(folder).push({ ...f, isOrphan });
    });

    folders.forEach((files, folderName) => {
        const folderEl = document.createElement('div');
        const isCollapsed = state.collapsedFolders.has(folderName);
        folderEl.className = `tree-folder ${isCollapsed ? 'collapsed' : ''}`;
        folderEl.innerHTML = `
            <span class="arrow-toggle">▾</span>
            <span>📂</span>
            <span style="font-weight:600;">${folderName}</span>
            <span style="font-size:10px; color:#64748b; margin-left:auto;">${files.length}</span>
        `;

        const group = document.createElement('div');
        group.className = `tree-children ${isCollapsed ? 'collapsed' : ''}`;

        folderEl.onclick = (e) => {
            e.stopPropagation();
            if (state.collapsedFolders.has(folderName)) {
                state.collapsedFolders.delete(folderName);
                folderEl.classList.remove('collapsed');
                group.classList.remove('collapsed');
            } else {
                state.collapsedFolders.add(folderName);
                folderEl.classList.add('collapsed');
                group.classList.add('collapsed');
            }
        };

        files.forEach(file => {
            const item = document.createElement('div');
            const isPinned = state.customContextFiles.has(file.id);
            item.className = `tree-file ${isPinned ? 'pinned-to-context' : ''}`;
            item.dataset.fileId = file.id;

            if (file.lines >= state.thresholds.large) item.classList.add('candidate-warn');
            if (file.id === state.selectedFileId) item.classList.add('selected');
            if (file.isOrphan) item.classList.add('orphan-file');

            item.innerHTML = `
                <span class="tree-icon">📄</span>
                <span class="tree-label">${file.name}</span>
                ${file.isOrphan ? '<span class="orphan-badge">orphan</span>' : ''}
                <button class="btn-tree-pin ${isPinned ? 'active' : ''}" title="Добавить / убрать файл из бандла (PIN)">📌</button>
            `;

            const pinBtn = item.querySelector('.btn-tree-pin');
            if (pinBtn) {
                pinBtn.onclick = (ev) => {
                    ev.stopPropagation();
                    toggleCustomContextFile(file.id);
                    updateTreePinStates();
                };
            }

            item.onclick = (e) => {
                e.stopPropagation();
                selectFile(file.id, true);
            };
            group.appendChild(item);
        });

        container.appendChild(folderEl);
        container.appendChild(group);
    });

    updateTreePinStates();
}

/**
 * Выбирает файл в дереве, обновляет инспектор и перерисовывает граф.
 *
 * @param {string} fileId - Идентификатор выбираемого файла.
 * @param {boolean} [shouldCenter=false] - Центрировать ли камеру на узле.
 * @returns {void}
 */
export function selectFile(fileId, shouldCenter = false) {
    state.selectedFileId = fileId;
    state.isOverviewMode = false;
    state.focusFiles = new Set([fileId]);
    state.excludedContextFiles.clear();

    ensureDrawerOpen();
    openInspector(fileId);

    document.querySelectorAll('.tree-file').forEach(el => {
        el.classList.toggle('selected', el.dataset.fileId === fileId);
    });
    updateTreePinStates();

    renderGraph(selectFile);
    updateContextPill();
    if (shouldCenter) centerNode(fileId);
}

export function initOrphanFilter() {
    const select = document.getElementById('orphan-filter-select');
    if (!select) return;

    select.value = state.orphanFilter;
    select.onchange = (e) => {
        state.orphanFilter = e.target.value;
        initTree();
        renderGraph(selectFile);
    };
}

export function updateContextPill() {
    const pill = document.getElementById('focus-context-pill');
    const text = document.getElementById('focus-context-text');
    if (!pill || !text) return;

    if (state.isOverviewMode || !state.selectedFileId) {
        pill.style.display = 'none';
    } else {
        const file = state.projectFiles.find(f => f.id === state.selectedFileId);
        pill.style.display = 'flex';
        text.innerText = `Фокус: ${file ? file.name : state.selectedFileId}`;
    }
}