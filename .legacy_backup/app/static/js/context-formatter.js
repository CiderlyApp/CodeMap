/**
 * @fileoverview Модуль загрузки исходного кода файлов и форматирования контекста для ИИ (LLM).
 * @module contextFormatter
 */

import { state } from './state.js';
import { getDeduplicatedBundleFileIds } from './bundle-engine.js';

/**
 * Загружает исходный код файла из памяти браузера или с бэкенд-сервера.
 *
 * @async
 * @param {Object} file - Объект метаданных файла из `state.projectFiles`.
 * @returns {Promise<string>} Текст исходного кода файла.
 */
export async function fetchFileContent(file) {
    if (file.content) return file.content;
    try {
        const resp = await fetch('/api/export_ai', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: [file.id] })
        });
        if (resp.ok) {
            const data = await resp.json();
            const raw = data.text || '';
            const match = raw.match(/<file[^>]*>([\s\S]*?)<\/file>/);
            return match ? match[1].trim() : raw;
        }
    } catch (e) {
        console.warn('Серверный код недоступен:', e);
    }
    return `// Файл: ${file.name}\n// Путь: ${file.id}\n// Строк: ${file.lines}`;
}

/**
 * Формирует единый текстовый блок из переданного списка ID файлов.
 *
 * @async
 * @param {string[]} targetIds - Упорядоченный массив относительных путей файлов.
 * @param {string} [bundleTitle='PROJECT'] - Заголовок бандла в шапке экспорта.
 * @returns {Promise<string>} Сформированный текст контекста.
 */
export async function formatFilesListForAI(targetIds, bundleTitle = 'PROJECT') {
    if (!Array.isArray(targetIds) || targetIds.length === 0) return '';

    const fileMap = new Map((state.projectFiles || []).map(f => [f.id, f]));
    const output = [];

    if (targetIds.length > 1) {
        output.push(`// ========================================================`);
        output.push(`// CONTEXT BUNDLE FOR: ${bundleTitle}`);
        output.push(`// TOTAL UNIQUE FILES (TRANSITIVE): ${targetIds.length}`);
        output.push(`// ========================================================\n`);
    }

    for (const fId of targetIds) {
        const fileObj = fileMap.get(fId);
        if (!fileObj) continue;

        const content = await fetchFileContent(fileObj);

        output.push(`// ========================================================`);
        output.push(`// FILE: ${fileObj.id}`);
        output.push(`// ========================================================`);
        output.push(content.trimEnd());
        output.push('\n');
    }

    return output.join('\n');
}

/**
 * Формирует итоговый текстовый Bundle для выбранного узла (или одиночного файла).
 *
 * @async
 * @param {string} rootFileId - ID корневого файла.
 * @param {boolean} [onlySingle=false] - Включать ли только сам выбранный файл.
 * @returns {Promise<string>} Сформированный текст контекста.
 */
export async function buildFormattedAIContext(rootFileId, onlySingle = false) {
    const fileMap = new Map((state.projectFiles || []).map(f => [f.id, f]));
    const targetIds = getDeduplicatedBundleFileIds(rootFileId, onlySingle);
    if (targetIds.length === 0) return '';

    const root = fileMap.get(rootFileId);
    const title = root ? root.name : (state.activeProjectName || 'BUNDLE');
    return formatFilesListForAI(targetIds, title);
}

/**
 * Формирует полный контекст абсолютно всех файлов текущего проекта.
 *
 * @async
 * @returns {Promise<string>} Сформированный текст всех файлов проекта.
 */
export async function buildEntireProjectAIContext() {
    const allIds = (state.projectFiles || []).map(f => f.id);
    const title = `ENTIRE PROJECT (${state.activeProjectName || 'ALL FILES'})`;
    return formatFilesListForAI(allIds, title);
}