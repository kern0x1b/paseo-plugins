import { test } from "node:test";
import assert from "node:assert/strict";
import { WatchWindow, WATCH_WINDOW_MS } from "../server/router/watch-window.js";

const HOUR_MS = 60 * 60 * 1000;

test("an item stays watched for a day after it was last listed, and not after", () => {
  const watch = new WatchWindow();
  const listedAt = Date.parse("2026-12-12T13:00:00Z");
  watch.record(new Map([[7, { title: "My MR" }]]), listedAt);

  watch.record(new Map(), listedAt + WATCH_WINDOW_MS);
  assert.equal(watch.has(7), true, "still watched exactly one day after it was listed");

  watch.record(new Map(), listedAt + WATCH_WINDOW_MS + 1);
  assert.equal(watch.has(7), false);
});

test("a later listing starts the window again", () => {
  const watch = new WatchWindow();
  const firstListing = Date.parse("2026-12-12T13:00:00Z");
  watch.record(new Map([[7, {}]]), firstListing);
  watch.record(new Map([[7, {}]]), firstListing + 20 * HOUR_MS);

  watch.record(new Map(), firstListing + 30 * HOUR_MS);

  assert.equal(watch.has(7), true);
});

test("details and the window survive serialize and a restart", () => {
  const watch = new WatchWindow();
  const now = Date.parse("2026-12-12T13:00:00Z");
  watch.record(new Map([[7, { title: "My MR", webUrl: "https://gitlab.example/mr/7" }]]), now);

  const restored = new WatchWindow(JSON.parse(JSON.stringify(watch.serialize())));

  assert.equal(restored.has(7), true);
  assert.deepEqual(restored.details(7), { title: "My MR", webUrl: "https://gitlab.example/mr/7" });
  assert.equal(restored.details(8), null);
  assert.deepEqual(restored.iids(), [7]);
});
