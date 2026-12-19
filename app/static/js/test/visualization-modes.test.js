/**
 * @fileoverview Автоматизированные тесты единого контракта CodeMap:
 * - Метрики графа и Tarjan SCC
 * - Геометрия маршрутизации рёбер
 * - Слоевой граф и свёрнутые папки
 * - Сборка Bundle: строго вперёд (файл + pinned + ВСЕ транзитивные зависимости),
 *   без обратных ссылок, с дедупликацией, фильтрацией типов и исключениями.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
    findStronglyConnectedComponents,
    computeGraphMetrics,
    segmentIntersectsRect,
    routeEdgeAvoidCards,
    computeLayeredGraphLayout,
    computeGraphLayout
} from '../graph-engine.js';
import {
    getDeduplicatedBundleFileIds,
    selectAllFilesToBundle,
    resetBundle
} from '../inspector-controller.js';
import { state } from '../state.js';

function setupTestState(files) {
    state.projectFiles = files;
    state.selectedFileId = files[0]?.id || null;
    state.isOverviewMode = false;
    state.activeEdgeTypes = new Set(['import', 'from_import', 'export', 're_export', 'dynamic', 'test']);
    state.customContextFiles = new Set();
    state.excludedContextFiles = new Set();
}

test('Tarjan SCC: обнаружение взаимных циклических зависимостей', () => {
    const testFiles = [
        { id: 'a.py', folder: 'pkg', dependencies: [{ target: 'b.py' }] },
        { id: 'b.py', folder: 'pkg', dependencies: [{ target: 'c.py' }] },
        { id: 'c.py', folder: 'pkg', dependencies: [{ target: 'a.py' }] },
        { id: 'orphan.py', folder: 'pkg', dependencies: [] }
    ];

    const cycles = findStronglyConnectedComponents(testFiles).filter(c => c.length > 1);
    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].length, 3);
});

test('Метрики графа: корректный расчёт In-degree, Out-degree и плотности', () => {
    const testFiles = [
        { id: 'core/db.py', folder: 'core', dependencies: [] },
        { id: 'services/user.py', folder: 'services', dependencies: [{ target: 'core/db.py' }] },
        { id: 'api/routes.py', folder: 'api', dependencies: [{ target: 'services/user.py' }, { target: 'core/db.py' }] },
        { id: 'orphan.py', folder: 'utils', dependencies: [] }
    ];

    const metrics = computeGraphMetrics(testFiles);
    assert.equal(metrics.inDegreeMap.get('core/db.py'), 2);
    assert.equal(metrics.outDegreeMap.get('api/routes.py'), 2);
    assert.equal(metrics.isolatedFiles.length, 1);
    assert.equal(metrics.crossModuleEdgesCount, 3);
    assert.ok(metrics.density > 0 && metrics.density < 1);
});

test('Маршрутизация: пересечение отрезка и коллинеарное касание грани карточки', () => {
    const cardRect = { x: 100, y: 100, width: 180, height: 68 };
    assert.equal(segmentIntersectsRect({ x: 50, y: 130 }, { x: 320, y: 130 }, cardRect, 0), true);
    assert.equal(segmentIntersectsRect({ x: 50, y: 50 }, { x: 320, y: 50 }, cardRect, 10), false);
    assert.equal(segmentIntersectsRect({ x: 50, y: 100 }, { x: 150, y: 100 }, cardRect, 0), true);
});

test('Маршрутизация: обход препятствий карточек через путевые каналы', () => {
    const srcRect = { x: 50, y: 100, width: 180, height: 68 };
    const obstacleRect = { x: 280, y: 100, width: 180, height: 68 };
    const tgtRect = { x: 520, y: 100, width: 180, height: 68 };

    const pathData = routeEdgeAvoidCards(srcRect, tgtRect, [srcRect, obstacleRect, tgtRect], 0);
    assert.ok(pathData.startsWith('M '));
    assert.ok(pathData.includes('Q') || pathData.includes('C'));
});

test('Слоевой граф: отсутствие дублирования узлов при ромбе и циклах', () => {
    const files = [
        { id: 'root.py', folder: 'src', dependencies: [{ target: 'a.py' }, { target: 'b.py' }] },
        { id: 'a.py', folder: 'src', dependencies: [{ target: 'shared.py' }] },
        { id: 'b.py', folder: 'src', dependencies: [{ target: 'shared.py' }] },
        { id: 'shared.py', folder: 'src', dependencies: [{ target: 'root.py' }] }
    ];

    const result = computeLayeredGraphLayout('root.py', files, 3);
    assert.equal(result.nodePositions.size, 4);
});

test('Карта проекта: свёрнутая папка не меняет исходную модель зависимостей', () => {
    const files = [
        { id: 'pkg/a.py', folder: 'pkg', dependencies: [{ target: 'core/b.py' }] },
        { id: 'pkg/c.py', folder: 'pkg', dependencies: [] },
        { id: 'core/b.py', folder: 'core', dependencies: [] }
    ];

    const { clusters, nodePositions } = computeGraphLayout(files, new Set(files.map(f => f.id)), new Set(['pkg']));
    assert.ok(clusters.find(c => c.folder === 'pkg').isCollapsed);
    assert.ok(nodePositions.get('pkg/a.py').isCollapsedFolder);
});

test('Bundle: собирает все транзитивные зависимости вперёд и НЕ тянет чужих потребителей', () => {
    setupTestState([
        { id: 'a.py', lines: 10, dependencies: [{ target: 'b.py', type: 'import' }] },
        { id: 'b.py', lines: 20, dependencies: [{ target: 'c.py', type: 'import' }] },
        { id: 'c.py', lines: 30, dependencies: [{ target: 'd.py', type: 'import' }] },
        { id: 'd.py', lines: 40, dependencies: [] },
        { id: 'unrelated.py', lines: 99, dependencies: [{ target: 'd.py', type: 'import' }] }
    ]);

    assert.deepEqual(getDeduplicatedBundleFileIds('a.py', false), ['a.py', 'b.py', 'c.py', 'd.py']);
    assert.deepEqual(getDeduplicatedBundleFileIds('a.py', true), ['a.py']);
});

test('Bundle: дедуплицирует ромб и безопасно обходит циклы', () => {
    setupTestState([
        { id: 'root.py', lines: 10, dependencies: [{ target: 'left.py' }, { target: 'right.py' }] },
        { id: 'left.py', lines: 10, dependencies: [{ target: 'shared.py' }] },
        { id: 'right.py', lines: 10, dependencies: [{ target: 'shared.py' }] },
        { id: 'shared.py', lines: 10, dependencies: [{ target: 'root.py' }] }
    ]);

    const bundle = getDeduplicatedBundleFileIds('root.py', false);
    assert.equal(bundle.length, 4);
    assert.equal(new Set(bundle).size, 4);
    assert.equal(bundle[0], 'root.py');
});

test('Bundle: разворачивает зависимости pinned-файлов даже при null rootFileId', () => {
    setupTestState([
        { id: 'p1.js', lines: 10, dependencies: [{ target: 'dep1.js', type: 'import' }, { target: 't1.js', type: 'test' }] },
        { id: 'dep1.js', lines: 15, dependencies: [] },
        { id: 't1.js', lines: 20, dependencies: [] },
        { id: 'other.js', lines: 30, dependencies: [] }
    ]);
    state.customContextFiles = new Set(['p1.js']);
    state.activeEdgeTypes = new Set(['import']);

    assert.deepEqual(getDeduplicatedBundleFileIds(null, false), ['p1.js', 'dep1.js']);
});

test('Bundle: исключённый файл не попадает и не разворачивает своих потомков', () => {
    setupTestState([
        { id: 'a.py', lines: 10, dependencies: [{ target: 'mid.py' }] },
        { id: 'mid.py', lines: 10, dependencies: [{ target: 'leaf.py' }] },
        { id: 'leaf.py', lines: 10, dependencies: [] }
    ]);
    state.excludedContextFiles = new Set(['mid.py']);

    assert.deepEqual(getDeduplicatedBundleFileIds('a.py', false), ['a.py']);
});

test('Bundle: «Выбрать все» и «Сбросить бандл»', () => {
    setupTestState([
        { id: 'a.py', lines: 10, dependencies: [] },
        { id: 'b.py', lines: 20, dependencies: [] },
        { id: 'c.py', lines: 30, dependencies: [] }
    ]);
    state.selectedFileId = null;
    state.excludedContextFiles = new Set(['b.py']);

    selectAllFilesToBundle();
    assert.deepEqual(getDeduplicatedBundleFileIds(null, false), ['a.py', 'b.py', 'c.py']);

    resetBundle();
    assert.deepEqual(getDeduplicatedBundleFileIds(null, false), []);
    assert.equal(state.customContextFiles.size, 0);
    assert.equal(state.excludedContextFiles.size, 0);
});