/**
 * @fileoverview Автоматизированные тесты для расширенных визуализаций CodeMap и изоляции Bundle:
 * - Архитектурные метрики (In/Out-degree, SCC Tarjan, плотность)
 * - Геометрический обход карточек при маршрутизации рёбер
 * - Слоевой граф без дублирования узлов
 * - Полный набор из 10 тестов корректности формирования Bundle и глубины обхода
 *
 * @module tests/visualizationModes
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
import { getDeduplicatedBundleFileIds } from '../inspector-controller.js';
import { state } from '../state.js';

/**
 * Сбрасывает глобальный state перед каждым тестом Bundle.
 *
 * @param {Array<Object>} files - Тестовый набор файлов проекта.
 * @param {number} [depth=2] - Глубина обхода.
 */
function resetStateForBundleTest(files, depth = 2) {
    state.projectFiles = files;
    state.selectedFileId = files[0]?.id || null;
    state.isOverviewMode = false;
    state.layeredSettings = { depth, direction: 'both' };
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

    const sccs = findStronglyConnectedComponents(testFiles);
    const cycles = sccs.filter(c => c.length > 1);

    assert.equal(cycles.length, 1);
    assert.equal(cycles[0].length, 3);
});

test('Метрики графа: корректный расчет In-degree, Out-degree и плотности', () => {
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
});

test('Маршрутизация: проверка пересечения отрезка с прямоугольником карточки', () => {
    const cardRect = { x: 100, y: 100, width: 180, height: 68 };
    assert.equal(segmentIntersectsRect({ x: 50, y: 130 }, { x: 320, y: 130 }, cardRect, 0), true);
    assert.equal(segmentIntersectsRect({ x: 50, y: 50 }, { x: 320, y: 50 }, cardRect, 10), false);
});

test('Маршрутизация: обход препятствий карточек через путевые каналы', () => {
    const srcRect = { x: 50, y: 100, width: 180, height: 68 };
    const obstacleRect = { x: 280, y: 100, width: 180, height: 68 };
    const tgtRect = { x: 520, y: 100, width: 180, height: 68 };

    const pathData = routeEdgeAvoidCards(srcRect, tgtRect, [srcRect, obstacleRect, tgtRect], 0);
    assert.ok(pathData.includes('Q') || pathData.includes('C'));
    assert.ok(pathData.startsWith('M '));
});

test('Слоевой граф: отсутствие дублирования узлов при ромбовидных путях и циклах', () => {
    const files = [
        { id: 'root.py', folder: 'src', dependencies: [{ target: 'a.py' }, { target: 'b.py' }] },
        { id: 'a.py', folder: 'src', dependencies: [{ target: 'shared.py' }] },
        { id: 'b.py', folder: 'src', dependencies: [{ target: 'shared.py' }] },
        { id: 'shared.py', folder: 'src', dependencies: [{ target: 'root.py' }] }
    ];

    const result = computeLayeredGraphLayout('root.py', files, 3);
    assert.equal(result.nodePositions.size, 4);
});

test('Карта проекта: свернутая папка не меняет исходную модель зависимостей', () => {
    const files = [
        { id: 'pkg/a.py', folder: 'pkg', dependencies: [{ target: 'core/b.py' }] },
        { id: 'pkg/c.py', folder: 'pkg', dependencies: [] },
        { id: 'core/b.py', folder: 'core', dependencies: [] }
    ];

    const collapsed = new Set(['pkg']);
    const { clusters, nodePositions } = computeGraphLayout(files, new Set(files.map(f => f.id)), collapsed);
    assert.ok(clusters.find(c => c.folder === 'pkg').isCollapsed);
    assert.ok(nodePositions.get('pkg/a.py').isCollapsedFolder);
});

// ============================================================================
// ТЕСТЫ 1–10 НА ФОРМИРОВАНИЕ И ИЗОЛЯЦИЮ BUNDLE (СОГЛАСНО ТЗ)
// ============================================================================

test('Тест 1: Режим «Весь проект» (isOverviewMode без корневого файла) включает все подходящие файлы проекта', () => {
    const files = [
        { id: 'a.dart', lines: 10, dependencies: [] },
        { id: 'b.dart', lines: 20, dependencies: [] },
        { id: 'c.dart', lines: 30, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);
    state.isOverviewMode = true;

    const bundle = getDeduplicatedBundleFileIds(null, false);
    assert.deepEqual(bundle, ['a.dart', 'b.dart', 'c.dart']);
});

test('Тест 2: Режим выбранного файла и «Только файл» (onlySingle) включает ровно то, что соответствует семантике', () => {
    const files = [
        { id: 'cid_11_label_scan_test.dart', lines: 94, dependencies: [{ target: 'recognition_camera_screen.dart', type: 'import' }] },
        { id: 'recognition_camera_screen.dart', lines: 494, dependencies: [{ target: 'search_cider_provider.dart', type: 'import' }] },
        { id: 'search_cider_provider.dart', lines: 489, dependencies: [{ target: 'api_service_provider.dart', type: 'import' }] },
        { id: 'api_service_provider.dart', lines: 186, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    // Кнопка «Только файл» (onlySingle = true)
    const singleFileBundle = getDeduplicatedBundleFileIds('cid_11_label_scan_test.dart', true);
    assert.deepEqual(singleFileBundle, ['cid_11_label_scan_test.dart']);

    // Бандл выбранного файла при глубине 2 (глубины 0, 1, 2)
    const transitiveBundle = getDeduplicatedBundleFileIds('cid_11_label_scan_test.dart', false);
    assert.deepEqual(transitiveBundle, [
        'cid_11_label_scan_test.dart',
        'recognition_camera_screen.dart',
        'search_cider_provider.dart'
    ]);
});

test('Тест 3: Несвязанные файлы и файлы, использующие общий модуль (reverseDeps), НЕ попадают в Bundle', () => {
    const files = [
        { id: 'cid_11_label_scan_test.dart', lines: 94, dependencies: [{ target: 'app_localizations.dart', type: 'import' }] },
        { id: 'app_localizations.dart', lines: 10124, dependencies: [] },
        // Посторонние файлы, которые тоже импортируют app_localizations.dart или вообще независимы:
        { id: 'cid_24_account_deletion_test.dart', lines: 120, dependencies: [{ target: 'app_localizations.dart', type: 'import' }] },
        { id: 'profile_screen.dart', lines: 300, dependencies: [{ target: 'app_localizations.dart', type: 'import' }] },
        { id: 'settings_screen.dart', lines: 250, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    const bundle = getDeduplicatedBundleFileIds('cid_11_label_scan_test.dart', false);
    assert.deepEqual(bundle, ['cid_11_label_scan_test.dart', 'app_localizations.dart']);
    assert.ok(!bundle.includes('cid_24_account_deletion_test.dart'), 'Соседний тест просочился через обратную связь!');
    assert.ok(!bundle.includes('profile_screen.dart'));
    assert.ok(!bundle.includes('settings_screen.dart'));
});

test('Тест 4: Файлы за пределами заданной глубины обхода НЕ включаются', () => {
    const files = [
        { id: 'd0.dart', lines: 10, dependencies: [{ target: 'd1.dart', type: 'import' }] },
        { id: 'd1.dart', lines: 10, dependencies: [{ target: 'd2.dart', type: 'import' }] },
        { id: 'd2.dart', lines: 10, dependencies: [{ target: 'd3.dart', type: 'import' }] },
        { id: 'd3.dart', lines: 10, dependencies: [{ target: 'd4.dart', type: 'import' }] },
        { id: 'd4.dart', lines: 10, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    const bundle = getDeduplicatedBundleFileIds('d0.dart', false);
    assert.deepEqual(bundle, ['d0.dart', 'd1.dart', 'd2.dart']);
    assert.ok(!bundle.includes('d3.dart'), 'Файл на глубине 3 не должен попадать при depth=2');
    assert.ok(!bundle.includes('d4.dart'), 'Файл на глубине 4 не должен попадать при depth=2');
});

test('Тест 5: Циклические зависимости не приводят к бесконечному обходу', () => {
    const files = [
        { id: 'a.dart', lines: 10, dependencies: [{ target: 'b.dart', type: 'import' }] },
        { id: 'b.dart', lines: 20, dependencies: [{ target: 'c.dart', type: 'import' }] },
        { id: 'c.dart', lines: 30, dependencies: [{ target: 'a.dart', type: 'import' }] }
    ];
    resetStateForBundleTest(files, 10);

    const bundle = getDeduplicatedBundleFileIds('a.dart', false);
    assert.deepEqual(bundle, ['a.dart', 'b.dart', 'c.dart']);
});

test('Тест 6: Один и тот же файл, достижимый несколькими путями (ромб), включается только один раз', () => {
    const files = [
        { id: 'root.py', lines: 50, dependencies: [{ target: 'left.py' }, { target: 'right.py' }] },
        { id: 'left.py', lines: 60, dependencies: [{ target: 'shared.py' }] },
        { id: 'right.py', lines: 70, dependencies: [{ target: 'shared.py' }] },
        { id: 'shared.py', lines: 80, dependencies: [] }
    ];
    resetStateForBundleTest(files, 3);

    const bundle = getDeduplicatedBundleFileIds('root.py', false);
    assert.equal(bundle.length, 4);
    assert.equal(new Set(bundle).size, 4);
    assert.equal(bundle.filter(id => id === 'shared.py').length, 1);
});

test('Тест 7: При выборе другого файла состав Bundle корректно пересчитывается', () => {
    const files = [
        { id: 'feature_a.js', lines: 100, dependencies: [{ target: 'util_a.js' }] },
        { id: 'util_a.js', lines: 50, dependencies: [] },
        { id: 'feature_b.js', lines: 200, dependencies: [{ target: 'util_b.js' }] },
        { id: 'util_b.js', lines: 75, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    const bundleA = getDeduplicatedBundleFileIds('feature_a.js', false);
    assert.deepEqual(bundleA, ['feature_a.js', 'util_a.js']);

    state.selectedFileId = 'feature_b.js';
    const bundleB = getDeduplicatedBundleFileIds('feature_b.js', false);
    assert.deepEqual(bundleB, ['feature_b.js', 'util_b.js']);
    assert.ok(!bundleB.includes('feature_a.js'));
});

test('Тест 8: При изменении глубины обхода состав Bundle пересчитывается', () => {
    const files = [
        { id: 'n0.js', lines: 10, dependencies: [{ target: 'n1.js' }] },
        { id: 'n1.js', lines: 20, dependencies: [{ target: 'n2.js' }] },
        { id: 'n2.js', lines: 30, dependencies: [{ target: 'n3.js' }] },
        { id: 'n3.js', lines: 40, dependencies: [] }
    ];
    resetStateForBundleTest(files, 1);

    assert.deepEqual(getDeduplicatedBundleFileIds('n0.js', false), ['n0.js', 'n1.js']);

    state.layeredSettings.depth = 2;
    assert.deepEqual(getDeduplicatedBundleFileIds('n0.js', false), ['n0.js', 'n1.js', 'n2.js']);

    state.layeredSettings.depth = 3;
    assert.deepEqual(getDeduplicatedBundleFileIds('n0.js', false), ['n0.js', 'n1.js', 'n2.js', 'n3.js']);
});

test('Тест 9: Суммарное количество строк соответствует фактическому содержимому Bundle', () => {
    const files = [
        { id: 'cid_11_label_scan_test.dart', lines: 94, dependencies: [{ target: 'recognition_camera_screen.dart' }] },
        { id: 'recognition_camera_screen.dart', lines: 494, dependencies: [{ target: 'search_cider_provider.dart' }] },
        { id: 'search_cider_provider.dart', lines: 489, dependencies: [{ target: 'api_service_provider.dart' }] },
        { id: 'api_service_provider.dart', lines: 186, dependencies: [] },
        { id: 'unrelated_huge_file.dart', lines: 100000, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    const bundleIds = getDeduplicatedBundleFileIds('cid_11_label_scan_test.dart', false);
    const fileMap = new Map(files.map(f => [f.id, f]));
    const totalLines = bundleIds.reduce((sum, id) => sum + (fileMap.get(id)?.lines || 0), 0);

    assert.equal(bundleIds.length, 3);
    assert.equal(totalLines, 94 + 494 + 489, 'Сумма строк должна быть ровно 1077, без учета глубины 3 и несвязанных файлов');
});

test('Тест 10: Смена режима с «Весь проект» на выбранный файл не оставляет в Bundle файлы из предыдущего режима', () => {
    const files = [
        { id: 'screen_a.dart', lines: 100, dependencies: [{ target: 'widget_a.dart' }] },
        { id: 'widget_a.dart', lines: 50, dependencies: [] },
        { id: 'screen_b.dart', lines: 200, dependencies: [] },
        { id: 'screen_c.dart', lines: 300, dependencies: [] }
    ];
    resetStateForBundleTest(files, 2);

    // Сначала в режиме «Весь проект»
    state.isOverviewMode = true;
    const allProjectBundle = getDeduplicatedBundleFileIds(null, false);
    assert.equal(allProjectBundle.length, 4);

    // Переключаемся на конкретный файл screen_a.dart
    state.isOverviewMode = false;
    state.selectedFileId = 'screen_a.dart';
    const focusedBundle = getDeduplicatedBundleFileIds('screen_a.dart', false);

    assert.deepEqual(focusedBundle, ['screen_a.dart', 'widget_a.dart']);
    assert.ok(!focusedBundle.includes('screen_b.dart'));
    assert.ok(!focusedBundle.includes('screen_c.dart'));
});