// F245: the broker is one process with one synchronous database, so a query that reads through the event table stops
// every request until it is done. On 2026-12-23 it stood still for 20 s and more, three times in a row, and the app
// that checks its callers against it stood still too.
//
// What read the table: the sweep, every 5 minutes, whole (created_at lies behind each event's data, so every page of a
// 600 MB file); and a channel's history, from one end until enough was found (LIKE cannot use the channel index). Now
// each finds its events through an index, and old events are removed a few at a time. test/bench/f245-big-store.mjs measures the same on a 600 MB database.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Bus } from "../src/broker/bus.mjs";
import { Store } from "../src/broker/store.mjs";
import { startBroker } from "../src/broker/index.mjs";
import { defaultConfig } from "../src/config.mjs";
import { matches } from "../src/protocol.mjs";
import { DAY, fillStore, GUI, RARE } from "./bench/big-store.mjs";

const admin = { id: "tok_test", name: "test", scopes: ["admin"] };
const LAST = Number.MAX_SAFE_INTEGER;

async function smallStore(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "listener-mcp-f245-"));
  const path = join(dir, "broker.db");
  const made = fillStore(path, { events: 6_000, chats: 13, resultBytes: 300, chatBytes: 100, ...options });
  const store = new Store(path);
  const bus = new Bus({ store, limits: defaultConfig().limits });
  t.after(async () => { bus.close(); store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  return { path, store, bus, ...made };
}

/** Everything the bus asks of the database while `fn` runs, as SQL. */
async function asked(store, fn) {
  const seen = new Set();
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => { seen.add(sql); return prepare(sql); };
  try { await fn(); } finally { store.db.prepare = prepare; }
  return [...seen];
}

test("every query on events and deliveries goes through an index, the sweep's too", async (t) => {
  const { store, bus } = await smallStore(t);
  const queries = await asked(store, async () => {
    const sent = bus.publish(admin, { channel: "mail/chat/session-001", data: { text: "hello" }, agent: "app:1" });
    bus.publish(admin, { channel: "mail/chat/session-001", data: { text: "hi" }, reply_to: sent.id });
    bus.event(admin, sent.id);
    for (const channel of [RARE, "mail/chat/**", "mail/*/session-001", "mail/**", "**"]) {
      await bus.history(admin, { channel, after: 0, limit: 20 });
      await bus.history(admin, { channel, after: store.lastSeq() - 30, limit: 20 });
      await bus.history(admin, { channel, before: LAST, limit: 20 });
    }
    const { subscription } = bus.attach(admin, { agent: "test:1", group: "agent-gone" });
    const { events } = await bus.next(admin, { subscription: subscription.id }, { max: 5 });
    bus.settle(admin, { subscription: subscription.id, event_ids: [events[0].id], outcome: "ack" });
    bus.touch(admin, subscription.id);
    bus.presence(admin, "mail/**");
    bus.groups(admin);
    bus.detach(admin, subscription.id);
    bus.attach(admin, { agent: "test:2", group: "from-the-start", channels: ["mail/chat/**"], from: "earliest" });
    bus.sweep();
    await bus.prune?.();
  });
  const about = queries.filter((sql) => /\b(events|deliveries)\b/.test(sql) && !/^\s*INSERT/i.test(sql));
  assert.ok(about.length >= 8, "the test sees the queries");
  for (const sql of about) {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row.detail));
    const shown = `${sql.replace(/\s+/g, " ")}\n  ${plan.join("\n  ")}`;
    // Reading in the order of an index and stopping at a LIMIT is no scan of the table; reading without either is.
    for (const line of plan) if (/^SCAN (e|events|d|deliveries)\b/.test(line)) assert.match(sql, /ORDER BY (e\.)?seq( ASC| DESC)? LIMIT/, `reads through the whole table:\n${shown}`);
    if (/\bchannel\s*(=|LIKE|>|<)/i.test(sql)) assert.match(plan.join("\n"), /events_channel/, `looks for a channel without the channel index:\n${shown}`);
    if (/\bgroup_name = \? AND/.test(sql) && /\bstate\b/.test(sql)) assert.match(plan.join("\n"), /group_name=\? AND state=\?/, `looks through delivered events for the open ones:\n${shown}`);
  }
});

test("history finds the same events as reading everything would", async (t) => {
  const { store, bus } = await smallStore(t);
  bus.publish(admin, { channel: "mail/chat", data: "the prefix itself" });
  bus.publish(admin, { channel: "mail/chatter/x", data: "a longer name is not below it" });
  const all = store.db.prepare("SELECT seq, channel FROM events ORDER BY seq").all().map((row) => ({ seq: Number(row.seq), channel: String(row.channel) }));
  const seqs = (events) => events.map((event) => event.seq);
  for (const pattern of [RARE, GUI, "mail/chat", "mail/chat/**", "mail/chat/*", "mail/*/session-003", "*/chat/*", "mail/**", "**", "mail/none", "none/**"]) {
    const want = all.filter((event) => matches(pattern, event.channel)).map((event) => event.seq);
    for (const limit of [1, 7, 500]) {
      assert.deepEqual(seqs(await bus.history(admin, { channel: pattern, after: 5_900, limit })), want.filter((seq) => seq > 5_900).slice(0, limit), `${limit} of ${pattern} after 5900`);
      assert.deepEqual(seqs(await bus.history(admin, { channel: pattern, before: LAST, limit })), want.slice(-limit), `newest ${limit} of ${pattern}`);
      assert.deepEqual(seqs(await bus.history(admin, { channel: pattern, before: 3_001, limit })), want.filter((seq) => seq < 3_001).slice(-limit), `${limit} of ${pattern} before 3001`);
      assert.deepEqual(seqs(await bus.history(admin, { channel: pattern, after: 3_000, limit })), want.filter((seq) => seq > 3_000).slice(0, limit), `${limit} of ${pattern} after 3000`);
    }
  }
});

test("results of screen commands are kept for days, chats for the whole retention period", async (t) => {
  const { store, bus } = await smallStore(t, { days: 40 });
  const oldest = (channel) => Number(store.db.prepare("SELECT MIN(created_at) AS at FROM events WHERE channel = ?").get(channel).at);
  let others = 0;
  const counting = setInterval(() => { others++; }, 1);
  bus.sweep();
  const { pruned } = await bus.prune();
  clearInterval(counting);
  const days = (Date.now() - oldest(GUI)) / DAY;
  assert.ok(days > 4 && days < 6, `the oldest screen command kept is ${days.toFixed(1)} days old`);
  const chat = (Date.now() - oldest("mail/chat/session-001")) / DAY;
  assert.ok(chat > 29 && chat <= 30.1, `the oldest chat message kept is ${chat.toFixed(1)} days old`);
  assert.ok(pruned > 2_000, `${pruned} removed`);
  assert.ok(others > 10, `other work went on while old events were removed (${others} turns)`);
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE event_seq NOT IN (SELECT seq FROM events)").get().n), 0, "their deliveries went with them");
  assert.deepEqual(await bus.prune(), { pruned: 0 }, "nothing is left to remove");
});

test("closing the broker ends a clean-up under way", async (t) => {
  const { store, bus } = await smallStore(t, { days: 60 });
  const pruning = bus.prune();
  bus.close();
  await pruning;
  assert.ok(Number(store.db.prepare("SELECT MIN(created_at) AS at FROM events").get().at) < Date.now() - 31 * DAY, "it stopped before the last old one");
});

test("a database from before is taken over: what its groups are owed is counted and delivered as before", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "listener-mcp-f245-old-"));
  const path = join(dir, "broker.db");
  const now = Date.now();
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      from_client TEXT NOT NULL, from_agent TEXT, to_agent TEXT, reply_to TEXT, created_at INTEGER NOT NULL, expires_at INTEGER);
    CREATE TABLE groups (name TEXT PRIMARY KEY, patterns TEXT NOT NULL, start_seq INTEGER NOT NULL, durable INTEGER NOT NULL, exclusive INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE deliveries (event_seq INTEGER NOT NULL REFERENCES events (seq) ON DELETE CASCADE, group_name TEXT NOT NULL, state TEXT NOT NULL, subscription_id TEXT, agent TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (event_seq, group_name));
    CREATE INDEX deliveries_queue ON deliveries (group_name, state, event_seq);
    INSERT INTO groups VALUES ('chat', '["mail/chat/*"]', 0, 1, 0, 'app', 1);`);
  const add = old.prepare("INSERT INTO events (id, channel, type, data, from_client, created_at, expires_at) VALUES (?, 'mail/chat/a', 'message', '{}', 'app', ?, ?)");
  const owe = old.prepare("INSERT INTO deliveries (event_seq, group_name, state, updated_at) VALUES (?, 'chat', ?, 0)");
  // 1 delivered, 2 expired, 3 and 4 still owed.
  [[null, "acked"], [now - 1_000, "pending"], [null, "pending"], [now + 60_000, "pending"]].forEach(([expires, state], i) => { add.run(`evt_${i + 1}`, now - 5_000, expires); owe.run(i + 1, state); });
  old.close();

  const store = new Store(path);
  const bus = new Bus({ store, limits: defaultConfig().limits });
  t.after(async () => { bus.close(); store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  await bus.prune();
  assert.equal(bus.groups(admin)[0].pending, 2, "the expired one is not counted");
  const { subscription } = bus.attach(admin, { agent: "test:1", group: "chat" });
  const { events } = await bus.next(admin, { subscription: subscription.id }, {});
  assert.deepEqual(events.map((event) => event.id), ["evt_3", "evt_4"]);
});

test("compact gives the space of old events back, and leaves a running broker's database alone", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "listener-mcp-f245-home-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const path = join(home, "broker.db");
  fillStore(path, { events: 4_000, chats: 13, resultBytes: 3_000 });
  const before = (await stat(path)).size;
  const env = { ...process.env, LISTENER_MCP_HOME: home };
  delete env.LISTENER_MCP_URL;
  const compact = (port) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../bin/listener-mcp.mjs", import.meta.url)), "compact"], { env: { ...env, LISTENER_MCP_PORT: String(port) }, windowsHide: true });

  const broker = await startBroker({ config: defaultConfig(), env, port: 0 });
  await assert.rejects(compact(broker.port), /is running/);
  await broker.close();
  assert.equal((await stat(path)).size, before, "nothing was rewritten");

  const { stdout } = await compact(broker.port);
  const after = (await stat(path)).size;
  assert.ok(after < before / 2, `${before} bytes became ${after}`);
  assert.equal(JSON.parse(stdout).bytes_after, after);
  const store = new Store(path);
  assert.equal(store.seqsBefore([GUI], LAST, 10).length, 10, "the recent ones are there");
  store.close();
});
