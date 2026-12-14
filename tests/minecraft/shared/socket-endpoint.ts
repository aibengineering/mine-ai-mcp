// A private listen generation and an atomically published alias on the endpoint's filesystem.
import { mkdir, mkdtemp, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface SocketEndpoint {
  readonly listenPath: string;
  publish(): Promise<void>;
  dispose(): Promise<void>;
}

/** Removes only a known owned name; a leftover child or denied directory is logged, never swept. */
async function removeOwned(remove: () => Promise<void>, cleanupFailed: (error: unknown) => void): Promise<void> {
  try { await remove(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    try { cleanupFailed(error); } catch { /* A logger cannot prevent the other cleanup steps (T8, 2026-11-27). */ }
  }
}

/** Keeps Bun's implicit unlink on a private path, even after the public alias has been displaced. */
export async function createSocketEndpoint(socketPath: string, cleanupFailed: (error: unknown) => void = () => {}, root = join(homedir(), ".cache", "mine-ai", "scenario-control")): Promise<SocketEndpoint> {
  const parent = dirname(socketPath);
  await mkdir(parent, { recursive: true });
  await mkdir(root, { recursive: true });
  const generation = await mkdtemp(join(root, "g-"));
  const listenPath = join(generation, "s.sock");
  let staging: string | undefined;
  let disposal: Promise<void> | undefined;
  const removeStaging = async (): Promise<void> => {
    if (!staging) return;
    const owned = staging;
    staging = undefined;
    await removeOwned(() => unlink(join(owned, "alias")), cleanupFailed);
    await removeOwned(() => rmdir(owned), cleanupFailed);
  };
  return {
    listenPath,
    publish: async () => {
      staging = await mkdtemp(join(parent, ".publish-"));
      try {
        await symlink(listenPath, join(staging, "alias"));
        await rename(join(staging, "alias"), socketPath);
      } finally { await removeStaging(); }
    },
    dispose: () => disposal ??= (async () => {
      await removeStaging();
      await removeOwned(() => unlink(listenPath), cleanupFailed);
      await removeOwned(() => rmdir(generation), cleanupFailed);
    })(),
  };
}
