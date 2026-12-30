import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { writePrivateFileAtomically } from "./storage.js";

// A legacy URL or retry can outlive a workspace, its worker and even the Host.
// Record the first workspace and permanently mark collisions with null. This
// history can veto a guess, but never grants access to a workspace.
export class SessionOwners {
  readonly #path: string;
  readonly #owners = new Map<string, string | null>();
  #loaded?: Promise<void>;
  #writes = Promise.resolve();
  #dirty = false;

  constructor(directory: string) {
    this.#path = join(directory, "session-owners.json");
  }

  private async load() {
    try {
      const state = JSON.parse(await readFile(this.#path, "utf8"));
      if (state?.version !== 1 || !state.owners || typeof state.owners !== "object" || Array.isArray(state.owners))
        throw new Error("Invalid session owner history");
      for (const [id, workspace] of Object.entries(state.owners)) {
        if (!id || (workspace !== null && (typeof workspace !== "string" || !/^[a-f0-9]{16}$/.test(workspace))))
          throw new Error("Invalid session owner history");
        this.#owners.set(id, workspace);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async observe(rows: Iterable<{ id: string; workspaceId: string }>) {
    await (this.#loaded ??= this.load());
    for (const { id, workspaceId } of rows) {
      const prior = this.#owners.get(id);
      if (prior === null || prior === workspaceId) continue;
      this.#owners.set(id, prior === undefined ? workspaceId : null);
      this.#dirty = true;
    }
    if (this.#dirty) {
      this.#dirty = false;
      this.#writes = this.#writes.catch(() => undefined).then(async () => {
        const owners = Object.fromEntries(this.#owners);
        await writePrivateFileAtomically(this.#path, JSON.stringify({ version: 1, owners }) + "\n");
      }).catch(error => { this.#dirty = true; throw error; });
    }
    await this.#writes;
  }

  ambiguous(id: string, workspaceId?: string) {
    const owner = this.#owners.get(id);
    return owner === null || (owner !== undefined && workspaceId !== undefined && owner !== workspaceId);
  }

  check(id: string, workspaceId?: string) {
    if (this.ambiguous(id, workspaceId)) throw new Error("Ambiguous session ID, specify a workspace");
  }
}
