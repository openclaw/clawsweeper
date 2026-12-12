/** Own each cleanup immediately so partial construction is exception-safe. */
export function createDisposalScope() {
  let disposed = false;
  const cleanups: Array<() => void> = [];
  const run = (cleanup: () => void): void => {
    try {
      cleanup();
    } catch {
      /* Release the remaining independent resources. */
    }
  };
  return {
    defer(cleanup: () => void): void {
      if (disposed) run(cleanup);
      else cleanups.push(cleanup);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      while (cleanups.length) run(cleanups.pop()!);
    },
  };
}
export type DisposalScope = ReturnType<typeof createDisposalScope>;

/** Do not publish a scene until all initial state has been applied. */
export function initializeOwnedScene<T extends { dispose(): void }>(
  create: () => T,
  initialize: (scene: T) => void,
): T {
  const scene = create();
  try {
    initialize(scene);
    return scene;
  } catch (error) {
    try {
      scene.dispose();
    } catch {
      /* Preserve the original initialization error. */
    }
    throw error;
  }
}

/** Preserve live-region nodes when their message has not changed. */
export function setTextIfChanged(target: { textContent: string | null }, text: string): void {
  if (target.textContent !== text) target.textContent = text;
}
