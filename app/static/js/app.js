/**
 * @fileoverview Главный контроллер и точка входа приложения CodeMap.
 * @module app
 */

import { PROJECT_DATA as DEMO_DATA } from './data.js';
import { state } from './state.js';
import {
    saveProjectToCache,
    loadAllCachedProjects,
    saveActiveProjectName,
    loadActiveProjectName,
    loadSettingsFromCache
} from './storage-cache.js';
import { renderGraph, initCanvasNavigation } from './canvas-controller.js';
import {
    openInspector,
    initDrawer,
    initCodeViewerTabs,
    initAICopyButtons
} from './inspector-controller.js';
import {
    initTree,
    initOrphanFilter,
    selectFile,
    updateContextPill
} from './tree-controller.js';
import {
    initProjectManager,
    switchActiveProject,
    updateCandidates
} from './project-controller.js';
import { initSettingsModal } from './settings-controller.js';
import { initSearch } from './search-controller.js';
import { mountRescanProjectButton } from './project-scanner.js';

document.addEventListener('DOMContentLoaded', async () => {
    try {
        await restoreFromLocalCache();
        initUI();
        initViewModeSwitcher();
        initEdgeTypeFilters();
        initLayeredControls();
        mountRescanProjectButton(handleRescanResult, () => state.ignoreSettings);
        updateCandidates();
        renderGraph(selectFile);

        if (state.selectedFileId) {
            openInspector(state.selectedFileId);
        }

        tryLoadServerGraph().catch((err) => {
            console.info('Серверный бэкенд недоступен, работаем с локальным кэшем:', err);
        });
    } catch (err) {
        console.error('Ошибка инициализации CodeMap:', err);
    }
});

function mapServerGraphToFiles(data) {
    const edgesBySource = new Map();
    (data.edges || []).forEach(e => {
        if (!edgesBySource.has(e.from)) edgesBySource.set(e.from, []);
        edgesBySource.get(e.from).push({
            target: e.to,
            type: e.type || 'import',
            statement: e.to
        });
    });

    const mappedFiles = (data.nodes || []).map(n => {
        const parts = n.id.split('/');
        const folder = parts.length > 1 ? parts.slice(0, -1).join('/') : 'root';
        const isTest = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.|_test\.|^test_/.test(n.id);
        return {
            id: n.id,
            name: n.label,
            folder,
            role: isTest ? 'test suite' : 'module',
            lines: n.lines || 1,
            language: n.ext === '.py' ? 'Python' : n.ext === '.dart' ? 'Dart' : 'TypeScript/JS',
            tags: [n.ext ? n.ext.replace('.', '').toUpperCase() : 'CODE'],
            exports: n.exports || [],
            content: n.content || '',
            dependencies: edgesBySource.get(n.id) || []
        };
    });

    const topLevelDirs = new Set(mappedFiles.map(f => f.id.split('/')[0]).filter(Boolean));
    const projectName = topLevelDirs.size === 1
        ? Array.from(topLevelDirs)[0]
        : 'server-workspace';

    return { projectName, mappedFiles };
}

async function handleRescanResult(result) {
    if (result.mode === 'local' && Array.isArray(result.files)) {
        const name = state.activeProjectName || 'local-project';
        state.projects.set(name, result.files);
        await saveProjectToCache(name, result.files);
        await switchActiveProject(name);
    } else if (result.mode === 'server' && result.data?.nodes) {
        const { projectName, mappedFiles } = mapServerGraphToFiles(result.data);
        state.projects.set(projectName, mappedFiles);
        await saveProjectToCache(projectName, mappedFiles);
        await switchActiveProject(projectName);
    }
}

function initViewModeSwitcher() {
    const modeButtons = document.querySelectorAll('.view-mode-btn');
    modeButtons.forEach(btn => {
        btn.onclick = () => {
            const targetMode = btn.dataset.mode;
            if (state.currentViewMode === targetMode) return;

            state.currentViewMode = targetMode;
            modeButtons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            renderGraph(selectFile);
            updateContextPill();
        };
    });
}

function initEdgeTypeFilters() {
    const checkboxes = document.querySelectorAll('.edge-filter-checkbox');
    checkboxes.forEach(cb => {
        cb.onchange = (e) => {
            const edgeType = e.target.dataset.edgeType;
            if (e.target.checked) {
                state.activeEdgeTypes.add(edgeType);
            } else {
                state.activeEdgeTypes.delete(edgeType);
            }
            initTree();
            if (state.selectedFileId || state.customContextFiles.size > 0) {
                openInspector(state.selectedFileId);
            }
            renderGraph(selectFile);
        };
    });
}

function initLayeredControls() {
    const depthSlider = document.getElementById('layered-depth-slider');
    const depthValue = document.getElementById('layered-depth-value');

    if (depthSlider && depthValue) {
        depthSlider.oninput = (e) => {
            const d = parseInt(e.target.value, 10);
            state.layeredSettings.depth = d;
            depthValue.innerText = d.toString();
            if (state.currentViewMode === 'layered') {
                renderGraph(selectFile);
            }
        };
    }
}

async function tryLoadServerGraph() {
    const resp = await fetch('/api/graph');
    if (!resp.ok) return;

    const data = await resp.json();
    if (data.nodes && data.nodes.length > 0) {
        const { projectName, mappedFiles } = mapServerGraphToFiles(data);
        state.projects.set(projectName, mappedFiles);
        await saveProjectToCache(projectName, mappedFiles);
        await switchActiveProject(projectName);
    }
}

async function restoreFromLocalCache() {
    try {
        const cachedProjects = await loadAllCachedProjects();
        if (cachedProjects && cachedProjects.size > 0) {
            state.projects = cachedProjects;
            const lastActive = await loadActiveProjectName();
            state.activeProjectName = (lastActive && state.projects.has(lastActive))
                ? lastActive
                : state.projects.keys().next().value;

            state.projectFiles = state.projects.get(state.activeProjectName) || [];
            if (state.projectFiles.length > 0) {
                state.selectedFileId = state.projectFiles[0].id;
            }
        } else {
            await saveProjectToCache('ciderly-demo', DEMO_DATA);
            await saveActiveProjectName('ciderly-demo');
        }

        const cachedSettings = await loadSettingsFromCache();
        if (cachedSettings) {
            if (cachedSettings.thresholds) state.thresholds = cachedSettings.thresholds;
            if (cachedSettings.ignoreSettings) state.ignoreSettings = cachedSettings.ignoreSettings;
        }
    } catch (e) {
        console.warn('Ошибка загрузки локального кэша:', e);
    }
}

function initUI() {
    initTree();
    initDrawer();
    initProjectManager();
    initAICopyButtons();
    initCanvasNavigation();
    initSearch();
    initSettingsModal();
    initOrphanFilter();
    initCodeViewerTabs();

    const explorerTitle = document.getElementById('btn-explorer-title');
    if (explorerTitle) {
        explorerTitle.onclick = () => {
            state.isOverviewMode = true;
            state.focusFiles.clear();
            state.selectedFileId = null;
            document.querySelectorAll('.tree-file').forEach(el => el.classList.remove('selected'));
            openInspector(null);
            renderGraph(selectFile);
            updateContextPill();
        };
    }

    const btnOverview = document.getElementById('btn-project-overview');
    if (btnOverview) {
        btnOverview.onclick = () => {
            state.isOverviewMode = true;
            state.focusFiles.clear();
            renderGraph(selectFile);
            updateContextPill();
        };
    }

    const pillClose = document.getElementById('btn-exit-focus-pill');
    if (pillClose) {
        pillClose.onclick = () => {
            state.isOverviewMode = true;
            state.focusFiles.clear();
            renderGraph(selectFile);
            updateContextPill();
        };
    }

    const label = document.getElementById('current-project-label');
    if (label) label.innerText = state.activeProjectName;
}