/**
 * @fileoverview Единый источник правды (Single Source of Truth) для CodeMap.
 * @module state
 */

import { PROJECT_DATA as DEMO_DATA } from './data.js';

export const state = {
    projects: new Map([['ciderly-demo', [...DEMO_DATA]]]),
    activeProjectName: 'ciderly-demo',
    projectFiles: [...DEMO_DATA],

    selectedFileId: DEMO_DATA[0]?.id || null,
    focusFiles: new Set(),
    isOverviewMode: true,
    isDrawerOpen: true,

    currentViewMode: 'map', // 'map' | 'layered' | 'free' | 'matrix'

    activeEdgeTypes: new Set(['import', 'from_import', 'export', 're_export', 'dynamic', 'test']),
    orphanFilter: 'all',

    // Контекст и Bundle для LLM
    excludedContextFiles: new Set(),
    customContextFiles: new Set(),

    collapsedFolders: new Set(),

    layeredSettings: {
        depth: 2,
        direction: 'both'
    },

    freeLayoutPositions: new Map(),
    freeSimulationRunning: false,

    matrixSettings: {
        level: 'files',
        searchQuery: '',
        sortBy: 'name',
        sortAsc: true,
        selectedCell: null
    },

    thresholds: {
        large: 500,
        critical: 1000
    },

    ignoreSettings: {
        excludeDirs: [
            'node_modules', '.git', '.next', 'dist', 'build', 'venv', '.venv', 'env',
            '__pycache__', '.dart_tool', '.idea', '.vscode', 'coverage', '.gradle', 'l10n'
        ],
        excludeFiles: ['freezed.dart', '.g.dart', 'app_localizations_', '*.min.js', '*.lock']
    },

    viewTransform: {
        x: 60,
        y: 40,
        scale: 0.85
    },
    isDragging: false,
    dragStart: { x: 0, y: 0 }
};