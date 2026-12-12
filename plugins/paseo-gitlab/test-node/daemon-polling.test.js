import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitLabDaemon } from "../server/router/daemon.js";
import { GitLabEventDispatcher } from "../server/router/dispatcher.js";
import { SubscriptionRegistry } from "../server/router/subscriptions.js";

function tempRegistry() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gitlab-router-test-")), "subscriptions.json");
  const registry = new SubscriptionRegistry(file);
  registry.setCoordinator("COORD");
  return registry;
}

function commentOnMyMr(id) {
  return {
    id,
    action_name: "commented on",
    author_username: "reviewer",
    target_type: "Note",
    note: { noteable_type: "MergeRequest", noteable_iid: 7, body: `comment ${id}` },
  };
}

function tempStateFile(state) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gitlab-router-test-")), "daemon-state.json");
  if (state) fs.writeFileSync(file, JSON.stringify(state));
  return file;
}

function makeDaemon({
  client,
  sendToPaseo,
  initRetryMs,
  scope,
  stateFile = tempStateFile(),
  watchMrs = true,
}) {
  const registry = tempRegistry();
  const dispatcher = new GitLabEventDispatcher({
    registry,
    config: { host: "https://gitlab.example", defaultProjectId: 1 },
    scope,
  });
  const sent = [];
  dispatcher.sendToPaseo = async (agentId, text) => {
    sent.push(text);
    return sendToPaseo ? sendToPaseo() : { success: true };
  };
  const daemon = new GitLabDaemon({
    client,
    dispatcher,
    registry,
    config: {},
    initRetryMs,
    scope,
    stateFile,
  });
  daemon.currentUser = { username: "me" };
  if (watchMrs) {
    daemon.watchedMrs.record(
      new Map([[7, { title: "My MR", webUrl: "https://gitlab.example/mr/7" }]]),
      Date.now(),
    );
  }
  return { daemon, sent };
}

test("events beyond the first page are fetched and delivered oldest first", async () => {
  const newest = Array.from({ length: 100 }, (_, index) => commentOnMyMr(300 - index));
  const older = [commentOnMyMr(200), commentOnMyMr(199), commentOnMyMr(150)];
  const pages = [];
  const client = {
    async getProjectEvents({ page }) {
      pages.push(page);
      return page === 1 ? newest : older;
    },
  };
  const { daemon, sent } = makeDaemon({ client });
  daemon.seenEventIds.add(150);

  const result = await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(result.success, true);
  assert.deepEqual(pages, [1, 2]);
  assert.equal(sent.length, 1, "one poll sends one message");
  assert.equal(sent[0].split("<channel ").length - 1, 102);
  assert.match(sent[0], /^<channel source="gitlab" kind="commented_on" /);
  assert.ok(sent[0].indexOf("comment 199") < sent[0].indexOf("comment 300"), "oldest first");
  assert.ok(!sent[0].includes("comment 150"), "an event seen before is not sent again");
});

test("an event whose delivery failed is retried on the next poll, and given up after three attempts", async () => {
  const client = {
    async getProjectEvents() {
      return [commentOnMyMr(10)];
    },
  };
  const { daemon, sent } = makeDaemon({
    client,
    sendToPaseo: () => ({ success: false, error: "paseo send: connection refused" }),
  });

  for (let poll = 0; poll < 4; poll++) {
    await daemon.checkEvents();
    await daemon.deliverQueuedEvents();
  }

  assert.equal(sent.length, 3);
  assert.equal(daemon.seenEventIds.has(10), true);
});

test("a failed initialization is retried instead of stopping the daemon", async () => {
  let attempts = 0;
  const client = {
    host: "https://gitlab.example",
    defaultProjectId: 1,
    async getCurrentUser() {
      attempts++;
      if (attempts === 1) throw new Error("getaddrinfo ENOTFOUND");
      return { username: "me", name: "Me" };
    },
    async getOpenedMergeRequests() {
      return [];
    },
    async getOpenedIssues() {
      return [];
    },
    async getTodos() {
      return [];
    },
    async getProjectEvents() {
      return [];
    },
    async getPipelines() {
      return [];
    },
  };
  const { daemon } = makeDaemon({ client, initRetryMs: 5 });
  daemon.running = true;

  const initialized = await daemon.initWithRetry();

  assert.equal(initialized, true);
  assert.equal(attempts, 2);
});

test("an event of a foreign MR is not sent, even with a project-wide subscription", async () => {
  const client = {
    async getProjectEvents() {
      return [
        {
          id: 20,
          action_name: "commented on",
          author_username: "someone",
          target_type: "Note",
          note: { noteable_type: "MergeRequest", noteable_iid: 999, body: "not ours" },
        },
      ];
    },
  };
  const { daemon, sent } = makeDaemon({ client });
  daemon.registry.add({ agentId: "COORD", projectId: 69, eventType: "all" });

  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 0);
});

test("a merge request pipeline that fails is sent, also when it starts and fails between two polls", async () => {
  let pipelines = [
    { id: 1, ref: "refs/merge-requests/7/head", status: "running", web_url: "https://gitlab.example/p/1" },
  ];
  const client = {
    async getPipelines({ scope }) {
      assert.equal(scope, undefined, "merge request pipelines are not limited to branches");
      return pipelines;
    },
  };
  const { daemon, sent } = makeDaemon({ client });

  await daemon.checkPipelines();
  await daemon.deliverQueuedEvents();
  assert.equal(sent.length, 0, "the first look only learns the current statuses");

  pipelines = [
    { id: 2, ref: "refs/merge-requests/7/head", status: "failed", web_url: "https://gitlab.example/p/2" },
    { id: 1, ref: "refs/merge-requests/7/head", status: "failed", web_url: "https://gitlab.example/p/1" },
  ];
  await daemon.checkPipelines();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /Pipeline #2 for !7: failed/);
  assert.match(sent[0], /Pipeline #1 for !7: running -> failed/);
});

test("everyone else's events skip mine and mine skip theirs", async () => {
  const foreign = {
    id: 30,
    action_name: "commented on",
    author_username: "someone",
    target_type: "Note",
    note: { noteable_type: "MergeRequest", noteable_iid: 999, body: "x".repeat(500) },
  };
  const client = {
    async getProjectEvents() {
      return [foreign, commentOnMyMr(31)];
    },
    async getOpenedMergeRequests() {
      return [{ iid: 7 }];
    },
    async getOpenedIssues() {
      return [];
    },
  };
  const others = makeDaemon({ client, scope: "others" });

  await others.daemon.checkEvents();
  await others.daemon.deliverQueuedEvents();

  assert.equal(others.sent.length, 1);
  assert.equal(others.sent[0].split("<channel ").length - 1, 1);
  assert.match(others.sent[0], /scope="others"/);
  assert.match(others.sent[0], /!999 commented on by @someone/);
  assert.ok(!others.sent[0].includes("comment 31"), "my own MR stays out of everyone else's events");
  assert.ok(others.sent[0].includes("x".repeat(300) + "…"), "long bodies of other people's events are cut");
});

test("after a restart the events that happened while the router was down are still sent", async () => {
  const lastPollAt = new Date(Date.now() - 60_000).toISOString();
  const before = { ...commentOnMyMr(40), created_at: new Date(Date.now() - 120_000).toISOString() };
  const during = { ...commentOnMyMr(41), created_at: new Date(Date.now() - 30_000).toISOString() };
  const client = {
    host: "https://gitlab.example",
    defaultProjectId: 1,
    async getCurrentUser() {
      return { username: "me", name: "Me" };
    },
    async getOpenedMergeRequests() {
      return [{ iid: 7 }];
    },
    async getOpenedIssues() {
      return [];
    },
    async getTodos() {
      return [];
    },
    async getProjectEvents() {
      return [during, before];
    },
    async getPipelines() {
      return [];
    },
  };
  const { daemon, sent } = makeDaemon({ client, stateFile: tempStateFile({ lastPollAt }) });

  await daemon.init();
  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /comment 41/);
  assert.ok(!sent[0].includes("comment 40"));
});

test("a batch that cannot be dispatched is undone and queued again, and the error goes up", async () => {
  const { daemon } = makeDaemon({ client: {} });
  const undone = [];
  daemon.queueEvent("event:1", commentOnMyMr(1), () => undone.push("event:1"));
  daemon.dispatcher.dispatchBatch = async () => {
    throw new Error("registry unreadable");
  };

  await assert.rejects(daemon.deliverQueuedEvents(), /registry unreadable/);
  assert.deepEqual(undone, ["event:1"]);
  assert.equal(daemon.pendingEvents.length, 1);
  assert.equal(daemon.pendingEvents[0].key, "event:1");
});

test("a comment on a merge request assigned after the last refresh is sent, not dropped", async () => {
  const client = {
    async getProjectEvents() {
      return [
        {
          ...commentOnMyMr(50),
          note: { noteable_type: "MergeRequest", noteable_iid: 8, body: "claude review" },
        },
      ];
    },
    async getOpenedMergeRequests() {
      return [{ iid: 8, title: "New MR", web_url: "https://gitlab.example/mr/8" }];
    },
    async getOpenedIssues() {
      return [];
    },
  };
  const { daemon, sent } = makeDaemon({ client });

  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /claude review/);
});

test("an approval and an unapproval of my merge request are sent once each, and only when they are new", async () => {
  const notes = [
    {
      id: 3,
      system: true,
      body: "unapproved this merge request",
      author: { username: "valentin" },
      created_at: "2026-12-12T12:00:00.000Z",
    },
    {
      id: 2,
      system: true,
      body: "approved this merge request",
      author: { username: "artem" },
      created_at: "2026-12-12T11:00:00.000Z",
    },
    {
      id: 1,
      system: true,
      body: "approved this merge request",
      author: { username: "old" },
      created_at: "2026-12-10T09:00:00.000Z",
    },
    {
      id: 4,
      system: false,
      body: "approved this merge request",
      author: { username: "fake" },
      created_at: "2026-12-12T11:30:00.000Z",
    },
    {
      id: 5,
      system: true,
      body: "assigned to @me",
      author: { username: "artem" },
      created_at: "2026-12-12T11:40:00.000Z",
    },
    {
      id: 6,
      system: true,
      body: "approved this merge request",
      author: { username: "me" },
      created_at: "2026-12-12T11:50:00.000Z",
    },
  ];
  const client = {
    async getMergeRequestNotes({ mrIid }) {
      assert.equal(mrIid, 7);
      return notes;
    },
  };
  const { daemon, sent } = makeDaemon({ client });
  daemon.approvalsSince = "2026-12-11T00:00:00.000Z";

  await daemon.checkApprovals();
  await daemon.deliverQueuedEvents();
  await daemon.checkApprovals();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].split("<channel ").length - 1, 2, "one event per approval note");
  assert.match(sent[0], /kind="approved"/);
  assert.match(sent[0], /kind="unapproved"/);
  assert.match(sent[0], /!7 approved by @artem: My MR/);
  assert.match(sent[0], /!7 unapproved by @valentin: My MR/);
  assert.ok(sent[0].includes("https://gitlab.example/mr/7#note_2"));
  assert.ok(!sent[0].includes("fake"), "a human comment with the same text is not an approval");
  assert.ok(!sent[0].includes("@old"), "an approval before the router started is not sent");
  assert.ok(!sent[0].includes("@me"), "my own approval is not sent");
});

test("the merge of my merge request is sent once, when the merge bot merged it after it left my lists", async (t) => {
  let assignedToMe = true;
  const client = {
    async getOpenedMergeRequests({ assigneeUsername }) {
      return assignedToMe && assigneeUsername === "me"
        ? [{ iid: 7, title: "My MR", web_url: "https://gitlab.example/mr/7" }]
        : [];
    },
    async getOpenedIssues() {
      return [];
    },
    async getProjectEvents() {
      return [
        {
          id: 50,
          action_name: "accepted",
          author_username: "merge.bot",
          target_type: "MergeRequest",
          target_iid: 7,
          target_title: "My MR",
        },
      ];
    },
  };
  const { daemon, sent } = makeDaemon({ client, watchMrs: false });
  await daemon.refreshRelevantItems();
  assignedToMe = false;
  const twoHoursLater = Date.now() + 2 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => twoHoursLater);
  await daemon.refreshRelevantItems();

  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();
  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].split("<channel ").length - 1, 1);
  assert.match(sent[0], /!7 accepted by @merge\.bot: My MR/);
});

test("a merge request I was listed on before a restart still routes its merge after the restart", async () => {
  const stateFile = tempStateFile();
  const listedBeforeRestart = {
    async getOpenedMergeRequests({ assigneeUsername }) {
      return assigneeUsername === "me"
        ? [{ iid: 7, title: "My MR", web_url: "https://gitlab.example/mr/7" }]
        : [];
    },
    async getOpenedIssues() {
      return [];
    },
  };
  const before = makeDaemon({ client: listedBeforeRestart, watchMrs: false, stateFile });
  await before.daemon.refreshRelevantItems();
  before.daemon.saveState();

  const merged = {
    id: 51,
    action_name: "accepted",
    author_username: "merge.bot",
    target_type: "MergeRequest",
    target_iid: 7,
    target_title: "My MR",
  };
  const afterRestart = makeDaemon({
    client: {
      async getOpenedMergeRequests() {
        return [];
      },
      async getOpenedIssues() {
        return [];
      },
      async getProjectEvents() {
        return [merged];
      },
    },
    watchMrs: false,
    stateFile,
  });
  await afterRestart.daemon.checkEvents();
  await afterRestart.daemon.deliverQueuedEvents();

  assert.equal(afterRestart.sent.length, 1);
  assert.match(afterRestart.sent[0], /!7 accepted by @merge\.bot: My MR/);
});

test("an approval that the project event and its system note both describe is sent once, with its link", async () => {
  const client = {
    async getProjectEvents() {
      return [
        {
          id: 60,
          action_name: "approved",
          author_username: "artem",
          target_type: "MergeRequest",
          target_iid: 7,
          target_title: "My MR",
        },
      ];
    },
    async getMergeRequestNotes() {
      return [
        {
          id: 2,
          system: true,
          body: "approved this merge request",
          author: { username: "artem" },
          created_at: "2026-12-12T11:00:00.000Z",
        },
      ];
    },
  };
  const { daemon, sent } = makeDaemon({ client });
  daemon.approvalsSince = "2026-12-12T10:00:00.000Z";

  await daemon.checkEvents();
  await daemon.checkApprovals();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].split("<channel ").length - 1, 1);
  assert.match(sent[0], /kind="approved"/);
  assert.ok(sent[0].includes("https://gitlab.example/mr/7#note_2"));
});

test("the others daemon sends approvals from the project events, because it reads no notes", async () => {
  const client = {
    async getProjectEvents() {
      return [
        {
          id: 61,
          action_name: "approved",
          author_username: "artem",
          target_type: "MergeRequest",
          target_iid: 999,
          target_title: "Their MR",
        },
      ];
    },
    async getOpenedMergeRequests() {
      return [];
    },
    async getOpenedIssues() {
      return [];
    },
  };
  const { daemon, sent } = makeDaemon({ client, scope: "others" });

  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /scope="others"/);
  assert.match(sent[0], /!999 approved by @artem: Their MR/);
});

test("a failing pipeline that the merge bot started on my merge request is sent", async () => {
  let pipelines = [];
  const client = {
    async getPipelines({ ref }) {
      return ref === "refs/merge-requests/7/head" ? pipelines : [];
    },
  };
  const { daemon, sent } = makeDaemon({ client });

  pipelines = [
    {
      id: 270350,
      ref: "refs/merge-requests/7/head",
      status: "running",
      web_url: "https://gitlab.example/p/1",
    },
  ];
  await daemon.checkPipelines();
  await daemon.deliverQueuedEvents();
  assert.equal(sent.length, 0, "a pipeline that is still running is not sent");

  pipelines = [
    {
      id: 270350,
      ref: "refs/merge-requests/7/head",
      status: "failed",
      web_url: "https://gitlab.example/p/1",
    },
  ];
  await daemon.checkPipelines();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /Pipeline #270350 for !7: running -> failed/);
});

test("the close of my issue is sent once, after the issue left the open list", async (t) => {
  let assignedToMe = true;
  const client = {
    async getOpenedMergeRequests() {
      return [];
    },
    async getOpenedIssues({ assigneeUsername }) {
      return assignedToMe && assigneeUsername === "me" ? [{ iid: 25583, title: "My issue" }] : [];
    },
    async getProjectEvents() {
      return [
        {
          id: 70,
          action_name: "closed",
          author_username: "artem",
          target_type: "Issue",
          target_iid: 25583,
          target_title: "My issue",
        },
      ];
    },
  };
  const { daemon, sent } = makeDaemon({ client, watchMrs: false });
  await daemon.refreshRelevantItems();
  assignedToMe = false;
  const twoHoursLater = Date.now() + 2 * 60 * 60 * 1000;
  t.mock.method(Date, "now", () => twoHoursLater);
  await daemon.refreshRelevantItems();

  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();
  await daemon.checkEvents();
  await daemon.deliverQueuedEvents();

  assert.equal(sent.length, 1);
  assert.match(sent[0], /#25583 closed by @artem: My issue/);
});
