// A cache of the factory's registry, in memory and optionally in a file. Losing it only costs reads.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface RegistryEntry {
  address: string;
  owner: string;
  marketId: string;
}

interface Row {
  entry: RegistryEntry;
  seen: number;
  read: number;
}

const SETTLES_MS = 3600_000; // an accepted create can still be appealed; after this it is final
const FRESH_MS = 300_000;

export class RegistryCache {
  readonly #rows = new Map<number, Row>();
  readonly #file: string | undefined;
  readonly #scope: string;

  /** `scope` names the network and factory: a file of another factory is ignored. */
  constructor(scope: string, file?: string) {
    this.#scope = scope;
    this.#file = file;
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved.scope === scope) for (const [i, row] of saved.rows) this.#rows.set(i, row);
    } catch { /* no file yet, or not readable: start empty */ }
  }

  get(i: number, now = Date.now()): RegistryEntry | undefined {
    const r = this.#rows.get(i);
    return r && (r.read - r.seen >= SETTLES_MS || now - r.read < FRESH_MS) ? r.entry : undefined;
  }

  set(i: number, entry: RegistryEntry, now = Date.now()): void {
    const old = this.#rows.get(i);
    const same = old?.entry.address === entry.address && old.entry.owner === entry.owner && old.entry.marketId === entry.marketId;
    this.#rows.set(i, { entry, seen: same ? old.seen : now, read: now });
  }

  save(): void {
    if (!this.#file) return;
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(`${this.#file}.tmp`, JSON.stringify({ scope: this.#scope, rows: [...this.#rows] }));
      renameSync(`${this.#file}.tmp`, this.#file);
    } catch (e) {
      console.error(`The registry cache was not saved: ${(e as Error).message}`);
    }
  }
}
