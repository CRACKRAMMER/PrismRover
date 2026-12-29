import {
  emptyBook,
  object,
  parseBook,
  type Board,
  type Filters,
  type Notebook,
  type QueryEntry,
} from "./board.logic";

// Only identifiers are inspected until the exact host, project, worktree,
// path and document match. Stale results and other documents never join.
export function recoveryIndex(active: string, keys: readonly string[]) {
  const result: { key: string; revision: string; branch?: string }[] = [];
  const base: unknown = JSON.parse(active);
  if (!Array.isArray(base) || base.length !== 7 || base[0] !== "bi.sql.v1")
    return [];
  for (const key of keys) {
    if (key === active) continue;
    let k: unknown;
    try {
      k = JSON.parse(key);
    } catch {
      continue;
    }
    if (
      !Array.isArray(k) ||
      (k.length !== 7 && k.length !== 8) ||
      !base.slice(0, 6).every((part, i) => k[i] === part) ||
      typeof k[6] !== "string" ||
      !k[6] ||
      k[6].length > 256 ||
      /[\x00-\x1f]/.test(k[6]) ||
      (k.length === 8 &&
        (typeof k[7] !== "string" || !/^[a-f0-9]{32}$/.test(k[7])))
    )
      continue;
    result.push({ key, revision: k[6], branch: k[7] });
  }
  return result.sort(
    (a, b) =>
      Number(b.revision === base[6]) - Number(a.revision === base[6]) ||
      b.revision.localeCompare(a.revision, undefined, { numeric: true }) ||
      a.key.localeCompare(b.key),
  );
}

export function forkBookKey(active: string, branch: string) {
  return JSON.stringify([...JSON.parse(active), branch]);
}

// A stale selection event must not write an old book over another
// window's text. Cursor and focus changes alone need no separate copy.
export function diverged(previous: Notebook, saved: unknown) {
  const stored = saved === undefined ? emptyBook() : parseBook(saved);
  return (
    !stored ||
    previous.pages.length !== stored.pages.length ||
    previous.pages.some(
      (page, i) =>
        page.id !== stored.pages[i].id || page.sql !== stored.pages[i].sql,
    )
  );
}

export function addQuery(book: Notebook, source?: QueryEntry): Notebook {
  if (book.pages.length >= 8) return book;
  let id = 1;
  while (book.pages.some((p) => p.id === id)) id++;
  const page = source ? { ...source, id } : { id, sql: "", start: 0, end: 0 };
  return { active: id, pages: [...book.pages, page] };
}

export function filterKey(board: Board) {
  return JSON.stringify([
    "bi.filters.v1",
    board.path,
    board.documentId,
    board.revision,
  ]);
}
export function selectionKey(board: Board) {
  return JSON.stringify(["bi.chart.v1", board.path, board.documentId]);
}

export function readFilters(board: Board, raw: unknown): Filters | undefined {
  if (!object(raw) || !board.controls.complete) return;
  const result: Filters = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const filter = board.controls.filters.find((f) => f.id === key);
    if (
      !filter ||
      !(
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      )
    )
      return;
    if (
      filter.options.length
        ? !filter.options.includes(value)
        : typeof value !== "string" ||
          !value ||
          value.length > 128 ||
          /[\x00-\x1f]/.test(value)
    )
      return;
    result[key] = value;
  }
  return result;
}

export function sameFilters(a: Filters, b: Filters): boolean {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, value]) => value === b[id])
  );
}
