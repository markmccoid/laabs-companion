import fs from "node:fs/promises";
import path from "node:path";
import type { AbsUser } from "./abs-client";
import { atomicWriteFile, renameWithRetry } from "./atomic-write";
import { HttpError, isErrnoException } from "./errors";
import { KeyedLock } from "./keyed-lock";

/** Fields every sidecar kind shares. */
export type SidecarHeader = {
  schemaVersion: number;
  absUserId: string;
  username: string;
  libraryItemId: string;
};

export type SidecarFileKind = "bookmarks" | "journal";

/** What differs between sidecar kinds; everything else is shared machinery. */
export type SidecarKind<T extends SidecarHeader> = {
  fileKind: SidecarFileKind;
  /** For messages, e.g. "Bookmark Sidecar". */
  label: string;
  /** Shape check beyond "a JSON object with a numeric schemaVersion". */
  isDocument: (parsed: Record<string, unknown>) => boolean;
  isWritable: (document: T) => boolean;
};

export type StoredFile<T> =
  | { kind: "missing" }
  | { kind: "ok"; document: T; raw: string }
  | { kind: "corrupt"; raw: string };

type Logger = Pick<Console, "info" | "warn">;

export const sidecarFileName = (fileKind: SidecarFileKind, absUserId: string) =>
  `.laabs.${fileKind}.${absUserId}.json`;
export const backupFileName = (fileKind: SidecarFileKind, absUserId: string, timestamp: number) =>
  `.laabs.${fileKind}.${absUserId}.${timestamp}.bak.json`;

export const serializeSidecar = (document: unknown) => `${JSON.stringify(document, null, 2)}\n`;

const sameUsername = (left: unknown, right: string) =>
  typeof left === "string" && left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * The content-independent part of a sidecar store: per-file locks, reading and
 * parsing, Sidecar Adoption, and `.bak.json` backups. One instance per kind.
 */
export class SidecarFiles<T extends SidecarHeader> {
  private readonly locks = new KeyedLock();
  /** Only live sidecars match: temp files and `.bak.json` backups have extra dot segments. */
  private readonly livePattern: RegExp;

  constructor(
    readonly kind: SidecarKind<T>,
    private readonly options: { now?: () => number; logger?: Logger } = {},
  ) {
    this.livePattern = new RegExp(`^\\.laabs\\.${kind.fileKind}\\.([A-Za-z0-9_-]+)\\.json$`);
  }

  now() {
    return (this.options.now ?? Date.now)();
  }

  private get logger(): Logger {
    return this.options.logger ?? console;
  }

  /**
   * Runs `work` under the user's file lock, with the file loaded (adopting an
   * orphaned one by username if needed). `target` is the path to write to.
   */
  withFile<R>(
    folder: string,
    user: AbsUser,
    libraryItemId: string,
    work: (target: string, stored: StoredFile<T>) => Promise<R>,
  ): Promise<R> {
    const target = path.join(folder, sidecarFileName(this.kind.fileKind, user.id));
    return this.locks.run(target, async () => {
      const stored = await this.loadOrAdopt(folder, target, user, libraryItemId);
      return work(target, stored);
    });
  }

  /** Keeps the replaced file as a hidden `.bak.json`, never overwriting an older backup. */
  async backup(folder: string, absUserId: string, raw: string) {
    let timestamp = this.now();
    for (;;) {
      const backupPath = path.join(folder, backupFileName(this.kind.fileKind, absUserId, timestamp));
      try {
        await fs.access(backupPath);
        timestamp += 1;
      } catch {
        await atomicWriteFile(backupPath, raw);
        return;
      }
    }
  }

  private async read(filePath: string): Promise<StoredFile<T>> {
    let raw: string;
    try {
      const stat = await fs.lstat(filePath);
      if (!stat.isFile()) {
        throw new HttpError(500, "sidecar_not_a_file", `${path.basename(filePath)} is not a regular file`);
      }
      raw = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") return { kind: "missing" };
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "corrupt", raw };
      const record = parsed as Record<string, unknown>;
      if (typeof record.schemaVersion !== "number" || !this.kind.isDocument(record)) return { kind: "corrupt", raw };
      return { kind: "ok", document: parsed as T, raw };
    } catch {
      return { kind: "corrupt", raw };
    }
  }

  private async loadOrAdopt(
    folder: string,
    target: string,
    user: AbsUser,
    libraryItemId: string,
  ): Promise<StoredFile<T>> {
    const stored = await this.read(target);
    if (stored.kind !== "missing") return stored;
    return this.adopt(folder, target, user, libraryItemId);
  }

  /**
   * Sidecar Adoption: after an ABS rebuild a user gets a new id, so their old
   * sidecar sits under the old id. Take it over when exactly one other sidecar
   * of this kind in the folder carries this username.
   */
  private async adopt(folder: string, target: string, user: AbsUser, libraryItemId: string): Promise<StoredFile<T>> {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    const candidates: { filePath: string; document: T }[] = [];
    for (const entry of entries) {
      const match = this.livePattern.exec(entry.name);
      if (!match || match[1] === user.id || !entry.isFile()) continue;
      const filePath = path.join(folder, entry.name);
      const candidate = await this.read(filePath).catch(() => ({ kind: "missing" }) as const);
      if (candidate.kind === "ok" && sameUsername(candidate.document.username, user.username)) {
        candidates.push({ filePath, document: candidate.document });
      }
    }
    if (candidates.length !== 1) {
      if (candidates.length > 1) {
        this.logger.warn(
          `Sidecar Adoption skipped in ${folder}: ${candidates.length} ${this.kind.fileKind} sidecars match username "${user.username}"`,
        );
      }
      return { kind: "missing" };
    }

    const [{ filePath, document }] = candidates;
    await renameWithRetry(filePath, target);
    this.logger.info(
      `Sidecar Adoption: ${path.basename(filePath)} -> ${path.basename(target)} for "${user.username}" in ${folder}`,
    );
    if (!this.kind.isWritable(document)) {
      const raw = await fs.readFile(target, "utf8");
      return { kind: "ok", document, raw };
    }
    const adopted: T = { ...document, absUserId: user.id, username: user.username, libraryItemId };
    const raw = serializeSidecar(adopted);
    await atomicWriteFile(target, raw);
    return { kind: "ok", document: adopted, raw };
  }
}
