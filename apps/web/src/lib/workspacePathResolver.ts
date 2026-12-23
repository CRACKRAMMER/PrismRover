/**
 * Resolves agent-cited file links across current worktree, linked folders, and
 * sibling worktrees — handling leading `./`, `#L42` / `:42` / `:42:10` line
 * suffixes, `file://` URLs, and Windows/POSIX separators
 * (inspired by `t3code/workspaceBasenameLookup.ts`, regressions #10553/#35337/#56754).
 */
export interface WorkspaceRootCandidate {
  id: string;
  path: string;
  isPrimary?: boolean;
  isLinkedFolder?: boolean;
}

export interface ResolvedWorkspaceFile {
  relativePath: string;
  line?: number;
  folderId?: string;
  worktreeId?: string;
}

function normSlashes(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function splitPathAndLine(raw: string): { pathPart: string; line?: number } {
  let clean = raw.trim();
  if (clean.startsWith("file://")) {
    try {
      const parsed = new URL(clean);
      let pathname = decodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
      clean = parsed.hash ? `${pathname}${parsed.hash}` : pathname;
    } catch {
      /* keep raw */
    }
  }
  // Handle #L42 or #L42-L55
  const hashIdx = clean.indexOf("#");
  if (hashIdx >= 0) {
    const frag = clean.slice(hashIdx + 1);
    const pathPart = clean.slice(0, hashIdx);
    const m = frag.match(/^L?(\d+)/i);
    return { pathPart, line: m ? Number(m[1]) : undefined };
  }
  // Handle path/to/file.ts:42 or path/to/file.ts:42:10 (careful not to strip Windows drive `C:`)
  const colonMatch = clean.match(/^(.*?):(\d+)(?::\d+)?$/);
  if (colonMatch && colonMatch[1].length > 1) {
    return { pathPart: colonMatch[1], line: Number(colonMatch[2]) };
  }
  return { pathPart: clean };
}

function hasUnsafeTraversal(rel: string): boolean {
  return (
    !rel ||
    rel.startsWith("/") ||
    rel.startsWith("#") ||
    /^[A-Za-z]:/.test(rel) ||
    /(^|\/)\.\.(\/|$)/.test(rel)
  );
}

export function resolveCitedFileHref(
  href: string,
  roots: WorkspaceRootCandidate[],
): ResolvedWorkspaceFile | null {
  if (!href || /^(?:https?|mailto|tel|javascript|data):/i.test(href.trim())) {
    return null;
  }
  const { pathPart, line } = splitPathAndLine(href);
  let normalized = normSlashes(pathPart);
  if (!normalized) return null;

  // Try matching absolute paths against registered roots (longest root first).
  const sortedRoots = [...roots]
    .filter((r) => !!r.path)
    .sort((a, b) => normSlashes(b.path).length - normSlashes(a.path).length);

  for (const r of sortedRoots) {
    const rootNorm = normSlashes(r.path);
    if (normalized === rootNorm) return null;
    if (normalized.startsWith(rootNorm + "/")) {
      const rel = normalized.slice(rootNorm.length + 1);
      if (hasUnsafeTraversal(rel)) return null;
      return {
        relativePath: rel,
        line,
        folderId: r.isLinkedFolder ? r.id : undefined,
        worktreeId: !r.isPrimary && !r.isLinkedFolder ? r.id : undefined,
      };
    }
  }

  // Strip leading `./` for relative citations (e.g. `./src/app.ts:12`).
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (hasUnsafeTraversal(normalized)) return null;
  return { relativePath: normalized, line };
}
