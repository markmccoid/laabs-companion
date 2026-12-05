/**
 * Journal Sidecar file format. A Journal Sidecar is the hidden
 * `.laabs.journal.<absUserId>.json` file a LAABS Companion keeps in an
 * Audiobookshelf item folder, next to the Bookmark Sidecar. It holds data
 * anchored to the book rather than to the audio (see
 * docs/future-enhancements.md, "Book journal"). LAABS Audio mirrors these types.
 */
import type { SidecarItemInfo } from "./sidecar-format";

export const JOURNAL_SIDECAR_SCHEMA_VERSION = 1;

/**
 * Rating scales LAABS Audio defines. The Companion stores any `scale` string
 * as given and never checks `value` against it; these are the agreed labels.
 *
 * - `5-star`: whole numbers 1–5.
 * - `5-star-half`: 0.5 to 5 in steps of 0.5.
 * - `10-star`: whole numbers 1–10.
 */
export const KNOWN_RATING_SCALES = ["5-star", "5-star-half", "10-star"] as const;
export type KnownRatingScale = (typeof KNOWN_RATING_SCALES)[number];
/** A known scale, or any other label a newer app writes. */
export type RatingScale = KnownRatingScale | (string & {});

export const MAX_RATING_SCALE_LENGTH = 50;

export type JournalRating = {
  /** App-defined. `null` means the user cleared the rating. */
  value: number | null;
  /** Which scale `value` was written in; `null` or absent when the app doesn't say. */
  scale?: RatingScale | null;
  /** Set by the app when the user rates; the merge keeps the newer one. */
  updatedAt: number;
};

export type JournalSidecarDocument = {
  schemaVersion: number;
  absUserId: string;
  username: string;
  libraryItemId: string;
  item: SidecarItemInfo;
  updatedAt: number;
  rating: JournalRating | null;
};

/** Body of `PUT /v1/items/:libraryItemId/journal`. A field left out is left unchanged. */
export type JournalSidecarWrite = {
  item?: SidecarItemInfo;
  rating?: JournalRating;
};

export const isJournalSchemaWritable = (document: Pick<JournalSidecarDocument, "schemaVersion">) =>
  document.schemaVersion <= JOURNAL_SIDECAR_SCHEMA_VERSION;
