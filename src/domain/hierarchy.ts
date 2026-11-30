import type { WorkItem } from '../api/generated/WorkItem';

export interface Node {
  item: WorkItem;
  children: Node[];
}

/** Builds the parent/child forest. Items whose parent is missing from the set become roots. */
export function buildForest(items: readonly WorkItem[]): Node[] {
  const nodes = new Map<number, Node>(items.map((item) => [item.id, { item, children: [] }]));
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.item.parent === null ? undefined : nodes.get(node.item.parent);
    (parent ? parent.children : roots).push(node);
  }
  return roots;
}
