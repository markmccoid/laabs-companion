import type { JournalRating } from "./journal-format";

/**
 * Last-write-wins on `rating.updatedAt`. The LAABS Companion runs the same
 * merge server-side, so keep this free of app imports. On a tie a cleared
 * rating wins, so a stale copy cannot bring back a rating the user removed;
 * otherwise `remote` (the stored copy, on the Companion) is kept.
 */
export const mergeJournalRating = (
  local: JournalRating | null | undefined,
  remote: JournalRating | null | undefined,
): JournalRating | null => {
  if (!local) return remote ?? null;
  if (!remote) return local;
  if (local.updatedAt !== remote.updatedAt) return local.updatedAt > remote.updatedAt ? local : remote;
  if ((local.value === null) !== (remote.value === null)) return local.value === null ? local : remote;
  return remote;
};
