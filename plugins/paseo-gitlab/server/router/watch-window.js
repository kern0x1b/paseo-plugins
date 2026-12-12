// How long a merge request or issue stays watched after the last refresh that listed it as mine.
// A merge or a close arrives after the item has left the open lists, and a merge request can be
// handed to the merge bot before it merges, so the item is kept for a day after it was last listed.
export const WATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

export class WatchWindow {
  // `saved` is the output of serialize() from an earlier run, so the window survives a restart.
  constructor(saved = []) {
    this.entries = new Map(saved);
  }

  // `listed` maps each iid that the refresh returned to its details.
  record(listed, nowMs) {
    for (const [iid, details] of listed) {
      this.entries.set(iid, { details, listedAt: nowMs });
    }
    for (const [iid, entry] of this.entries) {
      if (nowMs - entry.listedAt > WATCH_WINDOW_MS) this.entries.delete(iid);
    }
  }

  has(iid) {
    return this.entries.has(iid);
  }

  details(iid) {
    return this.entries.get(iid)?.details ?? null;
  }

  iids() {
    return Array.from(this.entries.keys());
  }

  serialize() {
    return Array.from(this.entries);
  }
}
