"""
Модуль алгоритмов анализа ориентированного графа зависимостей.

Реализует:
- Итеративный поиск циклов (DFS без риска ``RecursionError``).
- Двунаправленный поиск связанных компонентов (BFS за $O(V + E)$).
- Формирование изолированного Бандла (Smart Bundle) с отсечением глобальных роутеров и хабов.
"""

from __future__ import annotations

import os
from collections import deque
from typing import Any, Dict, List, Set, Tuple


def find_cycles_iterative(
    nodes: Dict[str, Dict[str, Any]],
    edges: List[Dict[str, str]],
) -> List[Dict[str, str]]:
    """
    Ищет циклические зависимости в ориентированном графе итеративным обходом в глубину (DFS).

    :param nodes: Словарь узлов графа.
    :type nodes: Dict[str, Dict[str, Any]]
    :param edges: Список ориентированных рёбер ``{"from": u, "to": v}``.
    :type edges: List[Dict[str, str]]
    :return: Отсортированный дедуплицированный список пар узлов, образующих циклы.
    :rtype: List[Dict[str, str]]
    """
    adj: Dict[str, List[str]] = {node: [] for node in nodes}
    for edge in edges:
        if edge["from"] in adj:
            adj[edge["from"]].append(edge["to"])

    circular_edges: Set[Tuple[str, str]] = set()
    visited: Set[str] = set()

    for start_node in nodes:
        if start_node in visited:
            continue

        path: List[str] = [start_node]
        stack_index: Dict[str, int] = {start_node: 0}
        visited.add(start_node)
        stack: List[Tuple[str, Any]] = [(start_node, iter(adj.get(start_node, [])))]

        while stack:
            _, neighbors_iter = stack[-1]
            try:
                neighbor = next(neighbors_iter)
                if neighbor in stack_index:
                    idx = stack_index[neighbor]
                    cycle_nodes = path[idx:]
                    for i in range(len(cycle_nodes)):
                        u = cycle_nodes[i]
                        v = cycle_nodes[(i + 1) % len(cycle_nodes)]
                        circular_edges.add((u, v))
                elif neighbor not in visited:
                    visited.add(neighbor)
                    stack_index[neighbor] = len(path)
                    path.append(neighbor)
                    stack.append((neighbor, iter(adj.get(neighbor, []))))
            except StopIteration:
                stack.pop()
                popped = path.pop()
                stack_index.pop(popped, None)

    return [{"from": u, "to": v} for u, v in sorted(circular_edges)]


def get_transitive_related_nodes(
    start_node: str,
    nodes: Dict[str, Dict[str, Any]],
    edges: List[Dict[str, str]],
) -> Set[str]:
    """
    Вычисляет полное множество транзитивных зависимостей узла (Upstream + Downstream) за $O(V + E)$.

    :param start_node: Идентификатор стартового файла (``rel_path``).
    :type start_node: str
    :param nodes: Словарь узлов графа.
    :type nodes: Dict[str, Dict[str, Any]]
    :param edges: Список рёбер графа.
    :type edges: List[Dict[str, str]]
    :return: Множество ID связанных файлов.
    :rtype: Set[str]
    """
    if start_node not in nodes:
        return set()

    forward_adj: Dict[str, List[str]] = {n: [] for n in nodes}
    backward_adj: Dict[str, List[str]] = {n: [] for n in nodes}
    for edge in edges:
        u, v = edge["from"], edge["to"]
        if u in forward_adj and v in forward_adj:
            forward_adj[u].append(v)
            backward_adj[v].append(u)

    def bfs(adj_map: Dict[str, List[str]]) -> Set[str]:
        visited: Set[str] = {start_node}
        queue: deque[str] = deque([start_node])
        while queue:
            curr = queue.popleft()
            for nxt in adj_map.get(curr, []):
                if nxt not in visited:
                    visited.add(nxt)
                    queue.append(nxt)
        return visited

    return bfs(forward_adj) | bfs(backward_adj)


def is_aggregator_hub(rel_path: str, out_degree: int) -> bool:
    """
    Определяет, является ли файл глобальным агрегатором (роутером, локализацией, barrel-файлом).

    Остановка обхода на таких файлах предотвращает попадание всех 100% файлов проекта
    в Бандл одного экрана через общие роутеры (например, ``app_routes.dart`` -> ``router_config.dart``).

    :param rel_path: Относительный путь к узлу.
    :type rel_path: str
    :param out_degree: Количество исходящих импортов из данного узла.
    :type out_degree: int
    :return: ``True``, если узел является глобальным хабом.
    :rtype: bool
    """
    filename = os.path.basename(rel_path).lower()
    hub_patterns = (
        "router_config.", "all_routes.", "app_routes.", "_routes.",
        "app_localizations", "index.ts", "index.js", "main.dart", "app.dart",
    )
    if any(p in filename for p in hub_patterns):
        return True
    return out_degree > 25


def compute_smart_bundle(
    start_node: str,
    nodes: Dict[str, Dict[str, Any]],
    edges: List[Dict[str, str]],
    max_depth: int = 4,
    pinned_nodes: List[str] | None = None,
) -> List[str]:
    """
    Собирает изолированный список файлов Бандла для выбранного узла.

    Идет строго по направлению исходящих импортов (Downstream: от чего зависит ``start_node``),
    не поднимаясь по родителям к роутерам и не разворачивая глобальные файлы-хабы.

    :param start_node: Корневой файл бандла (``rel_path``).
    :type start_node: str
    :param nodes: Словарь узлов графа.
    :type nodes: Dict[str, Dict[str, Any]]
    :param edges: Список рёбер графа.
    :type edges: List[Dict[str, str]]
    :param max_depth: Максимальная глубина обхода вглубь.
    :type max_depth: int
    :param pinned_nodes: Дополнительные закрепленные пользователем файлы.
    :type pinned_nodes: Optional[List[str]]
    :return: Упорядоченный список ``rel_path`` файлов, входящих в бандл.
    :rtype: List[str]
    """
    if start_node not in nodes:
        return []

    forward_adj: Dict[str, List[str]] = {n: [] for n in nodes}
    for edge in edges:
        u, v = edge["from"], edge["to"]
        if u in forward_adj and v in forward_adj:
            forward_adj[u].append(v)

    bundle_ordered: List[str] = [start_node]
    visited: Set[str] = {start_node}

    if pinned_nodes:
        for pin in pinned_nodes:
            if pin in nodes and pin not in visited:
                visited.add(pin)
                bundle_ordered.append(pin)

    queue: deque[Tuple[str, int]] = deque([(start_node, 0)])

    while queue:
        curr, depth = queue.popleft()
        if depth >= max_depth:
            continue

        targets = forward_adj.get(curr, [])
        if curr != start_node and is_aggregator_hub(curr, len(targets)):
            continue

        for nxt in targets:
            # Исключаем автогенерируемые языковые чанки локализации (app_localizations_en.dart и т.п.)
            if "app_localizations_" in nxt and "app_localizations" in curr:
                continue
            if nxt not in visited:
                visited.add(nxt)
                bundle_ordered.append(nxt)
                queue.append((nxt, depth + 1))

    return bundle_ordered