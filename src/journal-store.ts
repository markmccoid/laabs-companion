import type { AbsUser } from "./abs-client";
import { atomicWriteFile } from "./atomic-write";
import { HttpError } from "./errors";
import {
  JOURNAL_SIDECAR_SCHEMA_VERSION,
  isJournalSchemaWritable,
  type JournalSidecarDocument,
  type JournalSidecarWrite,
} from "./shared/journal-format";
import { mergeJournalRating } from "./shared/journal-merge";
import { SidecarFiles, serializeSidecar } from "./sidecar-files";

/** Fields the Companion owns on every write. Everything else on the file is preserved. */
const MANAGED_FIELDS = new Set(["schemaVersion", "absUserId", "username", "libraryItemId", "item", "updatedAt", "rating"]);

type Logger = Pick<Console, "info" | "warn">;

/**
 * Reads and writes Journal Sidecars (`.laabs.journal.<absUserId>.json`): a
 * user's book-level data such as their rating. Uses the same locks, adoption,
 * and backups as Bookmark Sidecars, in a separate file.
 */
export class JournalStore {
  private readonly files: SidecarFiles<JournalSidecarDocument>;
  private readonly logger: Logger;

  constructor(options: { now?: () => number; logger?: Logger } = {}) {
    this.logger = options.logger ?? console;
    this.files = new SidecarFiles<JournalSidecarDocument>(
      {
        fileKind: "journal",
        label: "Journal Sidecar",
        isDocument: (parsed) => parsed.rating === undefined || parsed.rating === null || typeof parsed.rating === "object",
        isWritable: isJournalSchemaWritable,
      },
      options,
    );
  }

  async read(folder: string, user: AbsUser, libraryItemId: string): Promise<JournalSidecarDocument | null> {
    return this.files.withFile(folder, user, libraryItemId, async (_target, stored) => {
      if (stored.kind === "missing") return null;
      if (stored.kind === "corrupt") {
        throw new HttpError(500, "sidecar_unreadable", "The Journal Sidecar is not valid JSON");
      }
      return stored.document;
    });
  }

  /**
   * Merges the body into the stored journal. A corrupt file is backed up and
   * replaced: the journal holds a few small values the app also keeps, so
   * refusing would only leave the user stuck.
   */
  async write(
    folder: string,
    user: AbsUser,
    libraryItemId: string,
    body: JournalSidecarWrite,
  ): Promise<JournalSidecarDocument> {
    return this.files.withFile(folder, user, libraryItemId, async (target, stored) => {
      if (stored.kind === "corrupt") {
        this.logger.warn(`Journal Sidecar in ${folder} is not valid JSON; backing it up and starting over`);
        await this.files.backup(folder, user.id, stored.raw);
      }
      const existing = stored.kind === "ok" ? stored.document : null;
      if (existing && !isJournalSchemaWritable(existing)) {
        throw new HttpError(
          409,
          "unsupported_schema",
          `The Journal Sidecar uses schemaVersion ${existing.schemaVersion}; this Companion writes ${JOURNAL_SIDECAR_SCHEMA_VERSION}`,
        );
      }

      const bodyExtras = Object.fromEntries(Object.entries(body).filter(([key]) => !MANAGED_FIELDS.has(key)));
      const document: JournalSidecarDocument = {
        ...(existing ?? {}),
        ...bodyExtras,
        schemaVersion: JOURNAL_SIDECAR_SCHEMA_VERSION,
        absUserId: user.id,
        username: user.username,
        libraryItemId,
        item: body.item ?? existing?.item ?? {},
        updatedAt: this.files.now(),
        rating: mergeJournalRating(body.rating, existing?.rating),
      };
      await atomicWriteFile(target, serializeSidecar(document));
      return document;
    });
  }
}
