export type Sheet = { id: number; rotation: number; deleted: boolean };
export type Plan = { pages: Sheet[]; past: Sheet[][]; future: Sheet[][] };
export type Change =
  | { type: 'rotate' | 'delete' | 'restore'; ids: Set<number> }
  | { type: 'move'; index: number; delta: -1 | 1 }
  | { type: 'reset' | 'undo' | 'redo' };

export function initialPlan(count: number): Plan {
  return {
    pages: Array.from({ length: count }, (_, i) => ({ id: i + 1, rotation: 0, deleted: false })),
    past: [], future: [],
  };
}

// History shares unchanged page records. Selection always uses original page IDs.
export function editPlan(plan: Plan, action: Change): Plan {
  const { pages, past, future } = plan;
  let next: Sheet[];
  switch (action.type) {
    case 'undo':
      return past.length ? { pages: past.at(-1)!, past: past.slice(0, -1), future: [...future, pages] } : plan;
    case 'redo':
      return future.length ? { pages: future.at(-1)!, past: [...past, pages], future: future.slice(0, -1) } : plan;
    case 'reset':
      next = initialPlan(pages.length).pages;
      break;
    case 'move': {
      const { index, delta } = action;
      const to = index + delta;
      if (!pages[index] || !pages[to]) return plan;
      next = pages.slice();
      [next[index], next[to]] = [pages[to], pages[index]];
      break;
    }
    default:
      next = pages.map(page => {
        if (!action.ids.has(page.id)) return page;
        if (action.type === 'rotate')
          return page.deleted ? page : { ...page, rotation: (page.rotation + 90) % 360 };
        const deleted = action.type === 'delete';
        return page.deleted === deleted ? page : { ...page, deleted };
      });
      if (next.every(page => page.deleted) || next.every((page, i) => page === pages[i])) return plan;
  }
  return { pages: next, past: [...past.slice(-29), pages], future: [] };
}

export function pageOperations(pages: Sheet[]) {
  const order: number[] = [], deletions: number[] = [];
  const rotations: { page: number; by: number }[] = [];
  for (const { id, deleted, rotation } of pages) {
    if (deleted) deletions.push(id);
    else {
      order.push(id);
      if (rotation) rotations.push({ page: id, by: rotation });
    }
  }
  const changed = !!(deletions.length || rotations.length || order.some((id, i) => id !== i + 1));
  return { order, deletions, rotations, changed };
}
