// ========================================================
// FILE: app/static/js/settings-controller.js
// ========================================================
/**
 * @fileoverview Контроллер модального окна настроек анализатора и фильтрации ресурсов.
 * @module settingsController
 */

import { state } from './state.js';
import { isFileIgnored } from './project-scanner.js';
import { saveSettingsToCache } from './storage-cache.js';
import { renderGraph } from './canvas-controller.js';
import { initTree, selectFile } from './tree-controller.js';
import { updateCandidates } from './project-controller.js';

export function applyIgnoreFilterToCurrentProject() {
    const { excludeDirs, excludeFiles } = state.ignoreSettings;
    const dirsSet = new Set(excludeDirs);

    const filtered = state.projectFiles.filter(file => {
        const dirSegments = file.id.split('/').slice(0, -1);
        if (dirSegments.some(seg => dirsSet.has(seg))) return false;
        if (file.folder && dirsSet.has(file.folder)) return false;
        if (isFileIgnored(file.name, excludeFiles)) return false;
        return true;
    });

    const validIds = new Set(filtered.map(f => f.id));
    state.projectFiles = filtered.map(file => ({
        ...file,
        dependencies: (file.dependencies || []).filter(d => validIds.has(d.target))
    }));

    if (state.activeProjectName) {
        state.projects.set(state.activeProjectName, state.projectFiles);
    }

    state.customContextFiles = new Set([...state.customContextFiles].filter(id => validIds.has(id)));
    state.excludedContextFiles = new Set([...state.excludedContextFiles].filter(id => validIds.has(id)));

    if (state.selectedFileId && !validIds.has(state.selectedFileId)) {
        state.selectedFileId = state.projectFiles[0]?.id || null;
    }
}

export function initSettingsModal() {
    const modal = document.getElementById('settings-modal');
    const openBtn = document.getElementById('btn-open-settings');
    const closeBtn = document.getElementById('btn-close-settings-modal');
    const cancelBtn = document.getElementById('btn-cancel-settings');
    const applyBtn = document.getElementById('btn-apply-settings');

    const largeInput = document.getElementById('thresh-large');
    const critInput = document.getElementById('thresh-critical');
    const dirsTextarea = document.getElementById('settings-exclude-dirs');
    const filesInput = document.getElementById('settings-exclude-files');

    if (!modal || !openBtn) return;

    const populateForm = () => {
        if (largeInput) largeInput.value = state.thresholds.large;
        if (critInput) critInput.value = state.thresholds.critical;
        if (dirsTextarea) dirsTextarea.value = (state.ignoreSettings?.excludeDirs || []).join(', ');
        if (filesInput) filesInput.value = (state.ignoreSettings?.excludeFiles || []).join(', ');
    };

    openBtn.onclick = () => {
        populateForm();
        modal.classList.add('active');
    };

    const close = () => modal.classList.remove('active');
    if (closeBtn) closeBtn.onclick = close;
    if (cancelBtn) cancelBtn.onclick = close;

    if (applyBtn) {
        applyBtn.onclick = async () => {
            if (largeInput) state.thresholds.large = parseInt(largeInput.value, 10) || 500;
            if (critInput) state.thresholds.critical = parseInt(critInput.value, 10) || 1000;

            if (dirsTextarea) {
                state.ignoreSettings.excludeDirs = dirsTextarea.value
                    .split(/[,\n]/)
                    .map(d => d.trim())
                    .filter(Boolean);
            }
            if (filesInput) {
                state.ignoreSettings.excludeFiles = filesInput.value
                    .split(/[,\n]/)
                    .map(f => f.trim())
                    .filter(Boolean);
            }

            await saveSettingsToCache({
                thresholds: state.thresholds,
                ignoreSettings: state.ignoreSettings
            });

            try {
                await fetch('/api/settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        exclude_dirs: state.ignoreSettings.excludeDirs.join(', '),
                        exclude_files: state.ignoreSettings.excludeFiles.join(', ')
                    })
                });
            } catch {
                // Автономный режим без бэкенда
            }

            applyIgnoreFilterToCurrentProject();
            close();
            updateCandidates();
            initTree();
            renderGraph(selectFile);
        };
    }
}