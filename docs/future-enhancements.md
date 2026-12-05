# Future enhancements

Ideas that have been discussed but not scheduled. Nothing here is implemented yet, and each section is a starting point for an ADR, not a final design.

1. [Book journal: rating and notes](#book-journal-rating-and-notes)

## Book journal: rating and notes

Let each user keep a rating and a free-text notes block for a book, stored by the Companion next to the audio, the same way Bookmark Sidecars are.

> **Status:** the rating is built (Journal Sidecar schema v1, `GET`/`PUT /v1/items/:libraryItemId/journal`). Notes and the library-wide ratings endpoint are still to do. The sections below are kept as the design for those.

### Where it lives: a second file, not the bookmarks file

Keep `.laabs.bookmarks.<absUserId>.json` unchanged and add a separate file:

```
.laabs.journal.<absUserId>.json
```

The split follows what the data is anchored to:

- **Bookmarks and clips** are anchored to the *audio*: they store time offsets and carry an Audio Fingerprint so they can be checked against the files.
- **Journal data** (rating, notes, and later things like finished dates or personal tags) is anchored to the *book*. Replacing the audio with a better rip must not touch it.

Reasons not to fold the journal into the bookmarks file:

- `mode=replace` backs up and overwrites the whole sidecar. In a combined file, a bookmark reset would also wipe the rating and notes unless it was scoped by hand.
- Bookmarks merge per record (last-write-wins on each record). A rating or a notes block is a single value with its own timestamp, which needs a different merge.
- The current sidecar already preserves unknown top-level fields, but it copies them over whole with no timestamp check. Putting `rating` there would seem to work while letting two devices silently overwrite each other.
- The bookmarks format is schema v1 (ADR 0046) and its types are mirrored into the app. A separate file needs no migration and versions on its own.
- A corrupt file only breaks one feature.

The name is *journal*, not *extras*: anything about the book goes here; anything tied to positions in the audio is a bookmark. A note at a timestamp is already a bookmark with a `note`.

### Shared machinery

Most of `SidecarStore` doesn't depend on the file's content: per-file locks, Sidecar Adoption by username after an Audiobookshelf rebuild, `.bak.json` backups, atomic writes, and item-folder resolution. Make the store take the file kind (bookmarks or journal) as a setting, and share a common header between the two formats. **Built:** `SidecarFiles` in `src/sidecar-files.ts` does this for both.

### Draft format

```ts
// .laabs.journal.<absUserId>.json
type JournalSidecarDocument = {
  schemaVersion: 1;
  // Same header as the Bookmark Sidecar, without any Audio Fingerprint.
  absUserId: string;
  username: string;
  libraryItemId: string;
  item: SidecarItemInfo;
  updatedAt: number;

  rating: { value: number | null; scale: string | null; updatedAt: number } | null;
  // Not built yet:
  notes: { text: string; updatedAt: number } | null;
  notesConflict: { text: string; updatedAt: number } | null;
};
```

### Rating scale: chosen by the app

The Companion stores `rating.value` as any finite number (or `null` to clear it) and never checks it against a range. LAABS Audio decides what the number means. The Companion has no UI and no search, so a fixed scale would only make it harder for the app to change its mind later.

`rating.scale` is an optional label saying which scale the app used when it wrote the value. The Companion stores it as given (any string up to 50 characters, or `null`). It lets the app tell an old 4-out-of-5 from a new 4-out-of-10 if it ever changes scale. These are the defined values, exported as `KNOWN_RATING_SCALES` from `src/shared/journal-format.ts`:

| `scale` | Values | Notes |
|---|---|---|
| `5-star` | whole numbers 1–5 | |
| `5-star-half` | 0.5 to 5 in steps of 0.5 | Use this rather than `5-star` when a value can be 4.5. |
| `10-star` | whole numbers 1–10 | The app can still *show* this as five stars with halves (value ÷ 2). |

A new scale only needs a new label in the app; the Companion doesn't change.

### Merge rules

**Rating:** last-write-wins on `rating.updatedAt`, which the app sets when the user rates. Clearing a rating writes `value: null` with a fresh `updatedAt` instead of removing the field, so the clear can win a merge and a stale device can't bring the old rating back (the same reason bookmarks use `deletedAt`). On a tie, a clear wins; otherwise the stored copy is kept. The merge is in `src/shared/journal-merge.ts` so the app can run the same rule.

**Notes:** one free-text block the user can open and edit at any time, merged last-write-wins on `notes.updatedAt`. To avoid silently losing text when two devices edit before syncing:

- The app sends the `updatedAt` it last saw (`baseUpdatedAt`) along with the new text.
- If the stored `updatedAt` doesn't match the base and the text is different, the Companion still keeps the newer edit, but saves the losing text in `notesConflict` instead of throwing it away.
- The app shows a "you edited this on another device" banner with both versions. Resolving it clears `notesConflict`.

### API

- `GET /v1/items/:libraryItemId/journal`: the user's journal for one item (rating, notes, any conflict). **Built** (rating only).
- `PUT /v1/items/:libraryItemId/journal`: write the rating and/or notes, with `baseUpdatedAt` for notes. **Built** (rating only). Leaving `rating` out of the body leaves the stored rating alone, so a later notes-only write won't touch it.
- `GET /v1/libraries/:libraryId/ratings?since=<ms>`: ratings only, for the whole library. See below.

### Ratings in the app's SQLite database

The app should copy ratings into its SQLite database, so search can filter on them and search results can show them. SQLite is a derived cache, and the journal file stays the source of truth. When the user rates a book, the app writes the journal first and then updates SQLite. Other devices fill SQLite from the Companion.

That needs a library-wide read, because the Companion is currently per item only. Without one, a new device would need one request per book before ratings show up in search. Fetching journals only when an item is opened would leave most search results without a rating.

The bulk endpoint `GET /v1/libraries/:libraryId/ratings?since=<ms>`:

- asks Audiobookshelf for the library's items (one new `abs-client` call),
- checks each item folder for the user's journal file,
- uses `since` as a check against the file's modified time, so a routine sync only reads files that changed,
- returns `[{ libraryItemId, value, updatedAt }]`.

It leaves notes out: they're larger and only needed when a book is opened, so they stay on the per-item endpoint.

This keeps the Companion stateless. The cost is one file-status check per item per call. That's fine on local disks, but could be slow for large libraries on network shares. If it becomes a problem, add an in-memory index that the Companion's own writes keep up to date, with a full scan at startup.

### Open questions

- Which other book-level fields belong in the journal from the start (finished dates, re-read count, personal tags)?
- How the library-wide ratings call performs on a large library over a network share, before deciding whether an index is needed.
