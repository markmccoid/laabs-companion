import type { AbsUser } from "./abs-client";
import { atomicWriteFile } from "./atomic-write";
import { HttpError } from "./errors";
import {
  BOOKMARK_SIDECAR_SCHEMA_VERSION,
  isSidecarSchemaWritable,
  type BookmarkSidecarDocument,
  type BookmarkSidecarWrite,
  type SidecarBookmarkRecord,
} from "./shared/sidecar-format";
import { mergeSidecarRecords } from "./shared/sidecar-merge";
import { SidecarFiles, serializeSidecar } from "./sidecar-files";

export type WriteMode = "merge" | "replace";

/** Fields the Companion owns on every write. Everything else on the file is preserved. */
const MANAGED_FIELDS = new Set([
  "schemaVersion",
  "absUserId",
  "username",
  "libraryItemId",
  "mediaKind",
  "item",
  "audioFingerprint",
  "episodeFingerprints",
  "updatedAt",
  "records",
]);

type Logger = Pick<Console, "info" | "warn">;

/**
 * Reads and writes Bookmark Sidecars in item folders (BookmarkSidecarImplementationPlan.md §2).
 * Every operation on one user's sidecar runs under that file's lock.
 */
export class SidecarStore {
  private readonly files: SidecarFiles<BookmarkSidecarDocument>;

  constructor(options: { now?: () => number; logger?: Logger } = {}) {
    this.files = new SidecarFiles<BookmarkSidecarDocument>(
      {
        fileKind: "bookmarks",
        label: "Bookmark Sidecar",
        isDocument: (parsed) => Array.isArray(parsed.records),
        isWritable: isSidecarSchemaWritable,
      },
      options,
    );
  }

  /** The user's sidecar, adopting an orphaned one by username if needed; null when there is none. */
  async read(folder: string, user: AbsUser, libraryItemId: string): Promise<BookmarkSidecarDocument | null> {
    return this.files.withFile(folder, user, libraryItemId, async (_target, stored) => {
      if (stored.kind === "missing") return null;
      if (stored.kind === "corrupt") {
        throw new HttpError(500, "sidecar_unreadable", "The Bookmark Sidecar is not valid JSON");
      }
      return stored.document;
    });
  }

  async write(
    folder: string,
    user: AbsUser,
    libraryItemId: string,
    body: BookmarkSidecarWrite,
    mode: WriteMode,
  ): Promise<BookmarkSidecarDocument> {
    return this.files.withFile(folder, user, libraryItemId, async (target, stored) => {
      if (stored.kind === "corrupt" && mode === "merge") {
        throw new HttpError(
          500,
          "sidecar_unreadable",
          "The Bookmark Sidecar is not valid JSON; use mode=replace to back it up and overwrite it",
        );
      }
      const existing = stored.kind === "ok" ? stored.document : null;
      if (existing && !isSidecarSchemaWritable(existing)) {
        throw new HttpError(
          409,
          "unsupported_schema",
          `The Bookmark Sidecar uses schemaVersion ${existing.schemaVersion}; this Companion writes ${BOOKMARK_SIDECAR_SCHEMA_VERSION}`,
        );
      }

      if (mode === "replace" && stored.kind !== "missing") {
        await this.files.backup(folder, user.id, stored.raw);
      }

      const records: SidecarBookmarkRecord[] =
        mode === "replace"
          ? mergeSidecarRecords(body.records, [])
          : mergeSidecarRecords(body.records, existing?.records ?? []);

      const bodyExtras = Object.fromEntries(
        Object.entries(body).filter(([key]) => !MANAGED_FIELDS.has(key)),
      );
      const document: BookmarkSidecarDocument = {
        ...(existing ?? {}),
        ...bodyExtras,
        schemaVersion: BOOKMARK_SIDECAR_SCHEMA_VERSION,
        absUserId: user.id,
        username: user.username,
        libraryItemId,
        mediaKind: body.mediaKind,
        item: body.item,
        audioFingerprint: body.audioFingerprint ?? null,
        episodeFingerprints:
          body.episodeFingerprints !== undefined ? body.episodeFingerprints : (existing?.episodeFingerprints ?? null),
        updatedAt: this.files.now(),
        records,
      };
      await atomicWriteFile(target, serializeSidecar(document));
      return document;
    });
  }
}
