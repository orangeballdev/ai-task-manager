// Which File rows may be deleted while honouring the `protected` flag. Pure; used by the
// age-based cleanup (src/lib/cleanup.ts) and task-output deletion (src/lib/task-cleanup.ts).

export interface FileCleanupNode {
  id: string;
  parentId: string | null;
  protected: boolean;
  createdAt: Date;
}

// Which File rows are safe to delete for age-based cleanup, honoring the
// `protected` flag. This needs the whole tree (not a plain age filter)
// because of two things the DB schema does that a naive filter would miss:
//
//   1. Protecting a folder must protect everything nested inside it, so a
//      protected flag on an ancestor exempts a descendant even if the
//      descendant itself isn't marked protected.
//   2. File.parentId cascades ON DELETE — deleting an old, unprotected
//      folder would delete every descendant row regardless of the
//      descendant's own age or protected flag. So a folder can only be
//      deleted if nothing anywhere in its subtree is protected.
export function computeDeletableFileIds(files: FileCleanupNode[], cutoff: Date): string[] {
  const byId = new Map(files.map((f) => [f.id, f]));
  const childrenOf = new Map<string, FileCleanupNode[]>();
  for (const f of files) {
    if (f.parentId) {
      const list = childrenOf.get(f.parentId);
      if (list) list.push(f);
      else childrenOf.set(f.parentId, [f]);
    }
  }

  const ancestorProtectedCache = new Map<string, boolean>();
  function hasProtectedAncestor(id: string): boolean {
    const cached = ancestorProtectedCache.get(id);
    if (cached !== undefined) return cached;
    const parentId = byId.get(id)?.parentId ?? null;
    const parent = parentId ? byId.get(parentId) : undefined;
    const result = !!parent && (parent.protected || hasProtectedAncestor(parent.id));
    ancestorProtectedCache.set(id, result);
    return result;
  }

  const subtreeProtectedCache = new Map<string, boolean>();
  function subtreeHasProtected(id: string): boolean {
    const cached = subtreeProtectedCache.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    let result = !!node?.protected;
    if (!result) {
      for (const child of childrenOf.get(id) ?? []) {
        if (subtreeHasProtected(child.id)) {
          result = true;
          break;
        }
      }
    }
    subtreeProtectedCache.set(id, result);
    return result;
  }

  return files
    .filter((f) => f.createdAt < cutoff && !hasProtectedAncestor(f.id) && !subtreeHasProtected(f.id))
    .map((f) => f.id);
}
