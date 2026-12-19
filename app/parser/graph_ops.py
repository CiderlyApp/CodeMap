"""
Модуль алгоритмов анализа ориентированного графа зависимостей.

Реализует:
- Итеративный поиск циклов (DFS без риска ``RecursionError``).
- Двунаправленный поиск связанных компонентов (BFS за O(V + E)).
- Формирование бандла (Downstream: файл + все его зависимости, включая зависимости закреплённых файлов).
"""

from __future__ import annotations

import os
from collections import deque
from typing import Any, Dict, List, Optional, Set, Tuple


def find_cycles_iterative(
    nodes: Dict[str, Dict[str, Any]],
    edges: List[Dict[str, str]],
) -> List[Dict[str, str]]:
    """Ищет циклические зависимости в ориентированном графе итеративным DFS."""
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
    """Вычисляет полное множество транзитивных зависимостей узла (Upstream + Downstream)."""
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
    Определяет глобальные агрегаторы маршрутизации и локализации (Flutter),
    чтобы экран через ``app_routes``/``router_config`` не затягивал весь проект.
    Обычные barrel-файлы (``index.ts``/``index.js``) не блокируются.
    """
    filename = os.path.basename(rel_path).lower()
    hub_patterns = (
        "router_config.", "all_routes.", "app_routes.", "_routes.",
        "app_localizations",
    )
    if any(p in filename for p in hub_patterns):
        return True
    return out_degree > 25


def compute_smart_bundle(
    start_node: str,
    nodes: Dict[str, Dict[str, Any]],
    edges: List[Dict[str, str]],
    max_depth: Optional[int] = None,
    pinned_nodes: Optional[List[str]] = None,
) -> List[str]:
    """
    Собирает дедуплицированный список файлов бандла строго по исходящим импортам (Downstream).

    - Включает ``start_node``, все ``pinned_nodes`` и транзитивные зависимости каждого из них.
    - При ``max_depth=None`` обходит все зависимости без обрезки по глубине.
    - Не поднимается вверх по обратным связям и не разворачивает роутер-хабы/чанки l10n.
    """
    if start_node not in nodes and not pinned_nodes:
        return []

    forward_adj: Dict[str, List[str]] = {n: [] for n in nodes}
    for edge in edges:
        u, v = edge["from"], edge["to"]
        if u in forward_adj and v in forward_adj:
            forward_adj[u].append(v)

    bundle_ordered: List[str] = []
    visited: Set[str] = set()
    queue: deque[Tuple[str, int]] = deque()
    roots: Set[str] = set()

    def enqueue_seed(node_id: str) -> None:
        if node_id in nodes and node_id not in visited:
            visited.add(node_id)
            roots.add(node_id)
            bundle_ordered.append(node_id)
            queue.append((node_id, 0))

    if start_node in nodes:
        enqueue_seed(start_node)
    if pinned_nodes:
        for pin in pinned_nodes:
            enqueue_seed(pin)

    while queue:
        curr, depth = queue.popleft()
        if max_depth is not None and depth >= max_depth:
            continue

        targets = forward_adj.get(curr, [])
        if curr not in roots and is_aggregator_hub(curr, len(targets)):
            continue

        for nxt in targets:
            if "app_localizations_" in nxt and "app_localizations" in curr:
                continue
            if nxt not in visited:
                visited.add(nxt)
                bundle_ordered.append(nxt)
                queue.append((nxt, depth + 1))

    return bundle_ordered