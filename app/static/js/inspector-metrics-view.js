/**
 * @fileoverview Представление вкладки «Метрики» в правой панели инспектора.
 * Отображает локальные метрики узла (In/Out-degree, участие в циклах) и общесистемные показатели графа.
 * @module inspectorMetricsView
 */

import { state } from './state.js';
import { computeGraphMetrics } from './graph-engine.js';

/**
 * Обновляет DOM-контейнер архитектурных метрик для выбранного файла.
 *
 * @param {string} fileId - Идентификатор выбранного файла.
 * @returns {void}
 */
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
                        ${cycleComp.map(cId => `<li><code>${cId.split('/').pop()}</code></li>`).join('')}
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