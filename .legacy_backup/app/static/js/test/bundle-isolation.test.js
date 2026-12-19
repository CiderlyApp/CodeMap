/**
 * @fileoverview Автотесты изоляции Бандла, разрешения импортов и статический детектор
 * утечки всех файлов проекта в бандл по кодовой базе фронтенда.
 *
 * Запуск: node --test app/static/js/test/bundle-isolation.test.js
 * @module test/bundle-isolation
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const JS_DIR = path.resolve(__dirname, '..');

/**
 * Эталонная функция вычисления изолированного Бандла (для проверки контракта).
 *
 * Правила изоляции:
 * 1. Идет ТОЛЬКО по ориентированным исходящим ребрам (`edge.from === curr`).
 * 2. Игнорирует эвристические/шумовые ребра `test_usage` / `usage`.
 * 3. Останавливает транзитивное ветвление на глобальных хабах (роутерах, l10n, barrel-файлах).
 *
 * @param {string} rootId - ID выбранного файла.
 * @param {Array<{from: string, to: string, type?: string}>} edges - Все ребра графа.
 * @param {Set<string>} [pinnedSet=new Set()] - Закрепленные вручную файлы (PINNED).
 * @param {number} [maxDepth=4] - Максимальная глубина обхода.
 * @returns {string[]} Список файлов бандла.
 */
function ReferenceSmartBundle(rootId, edges, pinnedSet = new Set(), maxDepth = 4) {
    if (!rootId) return [];

    const IGNORED_EDGE_TYPES = new Set(['test_usage', 'usage', 'heuristic']);
    const HUB_PATTERNS = [
        'router_config.',
        'all_routes.',
        'app_routes.',
        '_routes.',
        'app_localizations',
        '/l10n/',
        '/index.js',
        '/index.ts'
    ];

    const isHub = (nodeId, outDegree) => {
        const lower = nodeId.toLowerCase();
        return HUB_PATTERNS.some(p => lower.includes(p)) || outDegree > 25;
    };

    const outgoing = new Map();
    for (const e of edges) {
        if (!e || !e.from || !e.to) continue;
        if (e.type && IGNORED_EDGE_TYPES.has(e.type)) continue;
        if (!outgoing.has(e.from)) outgoing.set(e.from, []);
        outgoing.get(e.from).push(e.to);
    }

    const visited = new Set([rootId]);
    const bundle = [rootId];

    for (const pin of pinnedSet) {
        if (pin && !visited.has(pin)) {
            visited.add(pin);
            bundle.push(pin);
        }
    }

    const queue = [{ id: rootId, depth: 0 }];
    while (queue.length > 0) {
        const { id: curr, depth } = queue.shift();
        if (depth >= maxDepth) continue;

        const targets = outgoing.get(curr) || [];
        if (curr !== rootId && isHub(curr, targets.length)) {
            continue;
        }

        for (const target of targets) {
            if (target.includes('app_localizations_') && curr.includes('app_localizations')) {
                continue;
            }
            if (!visited.has(target)) {
                visited.add(target);
                bundle.push(target);
                queue.push({ id: target, depth: depth + 1 });
            }
        }
    }

    return bundle;
}

// ============================================================================
// ТЕСТ 1: Защита от захвата всех файлов через общий state.js (JS-проект)
// ============================================================================
test('Бандл контроллера НЕ должен захватывать остальные контроллеры через общий state.js', () => {
    // Эмулируем граф вашего JS-проекта (19 файлов, все импортируют state.js)
    const edges = [
        { from: 'js/search-controller.js', to: 'js/state.js', type: 'import' },
        { from: 'js/search-controller.js', to: 'js/ui.js', type: 'import' },
        // Остальные 16 файлов тоже импортируют state.js и ui.js:
        { from: 'js/matrix-controller.js', to: 'js/state.js', type: 'import' },
        { from: 'js/canvas-controller.js', to: 'js/state.js', type: 'import' },
        { from: 'js/tree-controller.js', to: 'js/state.js', type: 'import' },
        { from: 'js/settings-controller.js', to: 'js/state.js', type: 'import' },
        { from: 'js/network.js', to: 'js/state.js', type: 'import' },
        { from: 'js/graph-engine.js', to: 'js/state.js', type: 'import' },
        { from: 'js/main.js', to: 'js/search-controller.js', type: 'import' },
        { from: 'js/main.js', to: 'js/matrix-controller.js', type: 'import' }
    ];

    const bundle = ReferenceSmartBundle('js/search-controller.js', edges);

    assert.deepEqual(
        bundle,
        ['js/search-controller.js', 'js/state.js', 'js/ui.js'],
        'В бандл должны попасть только search-controller.js и его прямые импорты (state.js, ui.js)'
    );
    assert.ok(!bundle.includes('js/matrix-controller.js'), 'Чужой контроллер попал в бандл!');
    assert.ok(!bundle.includes('js/main.js'), 'Родительский main.js не должен попадать в бандл!');
});

// ============================================================================
// ТЕСТ 2: Защита от роутерного кольца (кейс 692 файла из скриншота Flutter)
// ============================================================================
test('Бандл экрана НЕ должен разворачивать все экраны приложения через app_routes -> router_config', () => {
    const edges = [
        // Целевой экран импортирует константы роутов и локализацию
        { from: 'lib/screens/cider_submission_success_screen.dart', to: 'lib/routes/app_routes.dart' },
        { from: 'lib/screens/cider_submission_success_screen.dart', to: 'lib/l10n/app_localizations.dart' },
        { from: 'lib/screens/cider_submission_success_screen.dart', to: 'lib/widgets/custom_button.dart' },
        // Цикл роутера, ведущий ко всем 692 экранам проекта
        { from: 'lib/routes/app_routes.dart', to: 'lib/config/router_config.dart' },
        { from: 'lib/config/router_config.dart', to: 'lib/routes/all_routes.dart' },
        { from: 'lib/routes/all_routes.dart', to: 'lib/screens/admin_screen.dart' },
        { from: 'lib/routes/all_routes.dart', to: 'lib/screens/profile_screen.dart' },
        // Языковые чанки локализации по 5500 строк
        { from: 'lib/l10n/app_localizations.dart', to: 'lib/l10n/app_localizations_en.dart' },
        { from: 'lib/l10n/app_localizations.dart', to: 'lib/l10n/app_localizations_ru.dart' }
    ];

    const bundle = ReferenceSmartBundle('lib/screens/cider_submission_success_screen.dart', edges);

    assert.deepEqual(bundle, [
        'lib/screens/cider_submission_success_screen.dart',
        'lib/routes/app_routes.dart',
        'lib/l10n/app_localizations.dart',
        'lib/widgets/custom_button.dart'
    ]);
    assert.ok(!bundle.includes('lib/screens/admin_screen.dart'), 'Роутер-хаб пропустил обход ко всем экранам!');
    assert.ok(!bundle.includes('lib/l10n/app_localizations_ru.dart'), 'Чанки переводов не должны попадать в бандл!');
});

// ============================================================================
// ТЕСТ 3: Игнорирование эвристических псевдо-связей test / usage
// ============================================================================
test('Бандл должен игнорировать эвристические связи типа test_usage / usage', () => {
    const edges = [
        { from: 'js/test/visualization-modes.test.js', to: 'js/graph-engine.js', type: 'import' },
        // Фальшивые связи usage, сгенерированные по совпадению слов:
        { from: 'js/graph-engine.js', to: 'js/matrix-controller.js', type: 'test_usage' },
        { from: 'js/matrix-controller.js', to: 'js/settings-controller.js', type: 'usage' }
    ];

    const bundle = ReferenceSmartBundle('js/test/visualization-modes.test.js', edges);
    assert.deepEqual(bundle, ['js/test/visualization-modes.test.js', 'js/graph-engine.js']);
});

// ============================================================================
// ТЕСТ 4: ДИАГНОСТИЧЕСКИЙ СКАНЕР ВАШЕГО ФРОНТЕНДА (локализатор бага в файлах js/)
// ============================================================================
test('Статический аудит файлов app/static/js/*.js на наличие багов сборки Бандла', () => {
    if (!fs.existsSync(JS_DIR)) return;

    const jsFiles = fs.readdirSync(JS_DIR).filter(f => f.endsWith('.js'));
    const suspiciousLocations = [];

    for (const file of jsFiles) {
        const fullPath = path.join(JS_DIR, file);
        const content = fs.readFileSync(fullPath, 'utf-8');
        const lines = content.split('\n');

        lines.forEach((line, idx) => {
            const lineNum = idx + 1;
            // Ищем места, где при обходе графа/бандла добавляются обратные ребра (e.to === ...)
            if (
                /if\s*\(\s*\w+\.to\s*===\s*/.test(line) &&
                (content.includes('bundle') || content.includes('Bundle') || content.includes('combined'))
            ) {
                suspiciousLocations.push(
                    `[Обратный обход графа в бандле] ${file}:${lineNum} -> ${line.trim()}`
                );
            }

            // Ищем старую сломанную регулярку ESM-импорта
            if (line.includes('(?:import|export\\s+(?:\\{')) {
                suspiciousLocations.push(
                    `[Сломанная регулярка ESM import] ${file}:${lineNum} -> ${line.trim()}`
                );
            }
        });
    }

    if (suspiciousLocations.length > 0) {
        console.warn('\n⚠️ НАЙДЕНЫ ПОТЕНЦИАЛЬНЫЕ ПРИЧИНЫ БАГА БАНДЛА В КОДЕ ФРОНТЕНДА:');
        suspiciousLocations.forEach(msg => console.warn('  • ' + msg));
    }

    // Проверяем, что в project-scanner.js больше нет сломанной регулярки ESM
    const scannerIssue = suspiciousLocations.find(s => s.includes('Сломанная регулярка ESM'));
    assert.equal(scannerIssue, undefined, `В project-scanner.js осталась старая регулярка: ${scannerIssue}`);
});