// @ts-check
// Persistence for the broker. Only the broker process opens the database, so
// there is exactly one writer; WAL mode keeps reads cheap while it writes.
//
// The store is deliberately dumb: it runs SQL and maps rows. Delivery policy
// (leases, retries, who may see what) lives in bus.mjs, so a different backend
// only has to reimplement this file's methods.
//
// The database is synchronous: while a query runs, the broker answers nobody. So
// every query on events and deliveries goes through an index and reads about as
// much as it returns, however old and large the table is (F245).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { matches } from "../protocol.mjs";

const schema = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  origins TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS pairing_grants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  from_client TEXT NOT NULL,
  from_agent TEXT,
  to_agent TEXT,
  reply_to TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS events_channel ON events (channel, seq);
CREATE INDEX IF NOT EXISTS events_reply_to ON events (reply_to);
CREATE TABLE IF NOT EXISTS groups (
  name TEXT PRIMARY KEY,
  patterns TEXT NOT NULL,
  start_seq INTEGER NOT NULL,
  durable INTEGER NOT NULL,
  exclusive INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  group_name TEXT NOT NULL REFERENCES groups (name) ON DELETE CASCADE,
  mode TEXT NOT NULL,
  token_id TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE (agent, group_name)
);
CREATE TABLE IF NOT EXISTS deliveries (
  event_seq INTEGER NOT NULL REFERENCES events (seq) ON DELETE CASCADE,
  group_name TEXT NOT NULL,
  state TEXT NOT NULL,
  subscription_id TEXT,
  agent TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_seq, group_name)
);
CREATE INDEX IF NOT EXISTS deliveries_queue ON deliveries (group_name, state, event_seq);
CREATE INDEX IF NOT EXISTS deliveries_holder ON deliveries (subscription_id, state);
CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  token_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

const json = (value) => JSON.stringify(value);
const parse = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };

/** The part of a pattern before its first wildcard: "mail/chat" of "mail/chat/**", "" of "*\/x". */
function literalPrefix(pattern) {
  const parts = pattern.split("/");
  const wild = parts.findIndex((part) => part === "*" || part === "**");
  return (wild < 0 ? parts : parts.slice(0, wild)).join("/");
}

export class Store {
  /** @param {string} path a file path, or ":memory:" */
  constructor(path) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    // Moving the write-ahead log into the database is part of some commit, and that commit's caller waits for it:
    // a tenth of the usual log at a time keeps that to some 20-40 ms (F245).
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 100; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(schema);
    // Databases from before exclusive groups lack the column.
    if (!this.db.prepare("PRAGMA table_info(groups)").all().some((column) => column.name === "exclusive")) {
      this.db.exec("ALTER TABLE groups ADD COLUMN exclusive INTEGER NOT NULL DEFAULT 0");
    }
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  }

  close() { this.db.close(); }

  /** Run `fn` atomically. */
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // --- tokens ---------------------------------------------------------------

  insertToken({ id, name, hash, scopes, origins = [], createdAt }) {
    this.db.prepare("INSERT INTO tokens (id, name, hash, scopes, origins, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, hash, json(scopes), json(origins), createdAt);
  }

  /** (Re)register the bootstrap admin token, even if an older row was revoked. */
  restoreAdmin({ id, hash, now }) {
    this.db.prepare("DELETE FROM tokens WHERE id = ? OR hash = ?").run(id, hash);
    this.insertToken({ id, name: "admin", hash, scopes: ["admin"], origins: [], createdAt: now });
  }

  tokenByHash(hash) {
    const row = this.db.prepare("SELECT * FROM tokens WHERE hash = ? AND revoked_at IS NULL").get(hash);
    return row ? this.#token(row) : null;
  }

  listTokens() {
    return this.db.prepare("SELECT * FROM tokens WHERE revoked_at IS NULL ORDER BY created_at").all().map((row) => this.#token(row));
  }

  revokeTokens({ id, name }, now) {
    const result = id
      ? this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id)
      : this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(now, name);
    return Number(result.changes);
  }

  touchToken(id, now) { this.db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now, id); }

  /** Origins any live token or pending pairing grant allows; used for CORS preflight. */
  knownOrigins(now) {
    const origins = new Set();
    for (const row of this.db.prepare("SELECT origins FROM tokens WHERE revoked_at IS NULL").all()) for (const origin of parse(String(row.origins), [])) origins.add(origin);
    for (const row of this.db.prepare("SELECT origin FROM pairing_grants WHERE used_at IS NULL AND expires_at > ?").all(now)) origins.add(String(row.origin));
    return origins;
  }

  #token(row) {
    return { id: row.id, name: row.name, scopes: parse(row.scopes, []), origins: parse(row.origins, []), created_at: row.created_at, last_used_at: row.last_used_at };
  }

  // --- pairing grants ---------------------------------------------------------

  insertGrant({ id, name, scopes, origin, expiresAt }) {
    this.db.prepare("INSERT INTO pairing_grants (id, name, scopes, origin, expires_at) VALUES (?, ?, ?, ?, ?)").run(id, name, json(scopes), origin, expiresAt);
  }

  /** Atomically claim the newest open grant for `origin`, or return null. */
  claimGrant(origin, now) {
    const row = this.db.prepare("SELECT * FROM pairing_grants WHERE origin = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1").get(origin, now);
    if (!row) return null;
    const claimed = this.db.prepare("UPDATE pairing_grants SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now, row.id);
    if (!Number(claimed.changes)) return null;
    return { id: row.id, name: row.name, scopes: parse(row.scopes, []), origin: row.origin };
  }

  // --- events -----------------------------------------------------------------

  insertEvent(event) {
    const result = this.db.prepare(`INSERT INTO events (id, channel, type, data, from_client, from_agent, to_agent, reply_to, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(event.id, event.channel, event.type, json(event.data), event.from_client, event.from_agent ?? null, event.to_agent ?? null, event.reply_to ?? null, event.created_at, event.expires_at ?? null);
    return Number(result.lastInsertRowid);
  }

  eventById(id) {
    const row = this.db.prepare("SELECT * FROM events e WHERE id = ?").get(id);
    return row ? this.#event(row) : null;
  }

  lastSeq() { return Number(this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get()?.seq ?? 0); }

  /** The event numbered `seq`, or null when it has been removed. */
  eventBySeq(seq) {
    const row = this.db.prepare("SELECT * FROM events WHERE seq = ?").get(seq);
    return row ? this.#event(row) : null;
  }

  /** Numbers of the events on channels matching any of the patterns, oldest first, after `after`. */
  seqsAfter(patterns, after, limit) { return this.#seqs(patterns, after, Number.MAX_SAFE_INTEGER, limit, "ASC"); }

  /** The same before `before`, newest first, for history pages that start from the end. */
  seqsBefore(patterns, before, limit) { return this.#seqs(patterns, 0, before, limit, "DESC"); }

  /** Up to `limit` numbers with after < seq < before on matching channels, from one end. Reads no event's data. */
  #seqs(patterns, after, before, limit, order) {
    if (patterns.includes("**")) {
      return this.db.prepare(`SELECT seq FROM events WHERE seq > ? AND seq < ? ORDER BY seq ${order} LIMIT ?`).all(after, before, limit).map((row) => Number(row.seq));
    }
    // Catching up, as a chat does every second: hardly anything is newer, on any channel.
    if (order === "ASC" && this.lastSeq() - after <= 500) {
      return this.db.prepare("SELECT seq, channel FROM events WHERE seq > ? AND seq < ? ORDER BY seq LIMIT 500").all(after, before)
        .filter((row) => patterns.some((pattern) => matches(pattern, String(row.channel)))).slice(0, limit).map((row) => Number(row.seq));
    }
    // One channel at a time from the (channel, seq) index, which holds all it takes to pick the page.
    // Once a page is full, later channels are asked only for what would enter it.
    const find = this.db.prepare(`SELECT seq FROM events WHERE channel = ? AND seq > ? AND seq < ? ORDER BY seq ${order} LIMIT ?`);
    let picked = [];
    for (const channel of this.channels(patterns)) {
      const found = find.all(channel, after, before, limit).map((row) => Number(row.seq));
      if (!found.length) continue;
      picked = [...picked, ...found].sort(order === "ASC" ? (a, b) => a - b : (a, b) => b - a).slice(0, limit);
      if (picked.length === limit) { if (order === "ASC") before = picked[limit - 1]; else after = picked[limit - 1]; }
    }
    return picked;
  }

  /** The channels with events that match any of the patterns: one index step per channel, however many events. */
  channels(patterns) {
    const found = new Set();
    for (const pattern of patterns) {
      const prefix = literalPrefix(pattern);
      if (prefix === pattern) { found.add(pattern); continue; }
      // Below "a/b" lie the names from "a/b/" up to "a/b0": "0" comes right after "/". Channels are ASCII.
      const [from, to] = prefix ? [`${prefix}/`, `${prefix}0`] : ["", "\u007f"];
      const below = this.db.prepare(`WITH RECURSIVE names (name) AS (
          SELECT MIN(channel) FROM events WHERE channel >= ? AND channel < ?
          UNION ALL SELECT (SELECT MIN(channel) FROM events WHERE channel > name AND channel < ?) FROM names WHERE name IS NOT NULL)
        SELECT name FROM names WHERE name IS NOT NULL`).all(from, to, to).map((row) => String(row.name));
      for (const channel of prefix ? [prefix, ...below] : below) if (matches(pattern, channel)) found.add(channel);
    }
    return [...found];
  }

  repliesTo(eventId) {
    return this.db.prepare("SELECT * FROM events e WHERE reply_to = ? ORDER BY seq").all(eventId).map((row) => this.#event(row));
  }

  #event(row) {
    return {
      seq: Number(row.seq), id: row.id, channel: row.channel, type: row.type, data: parse(row.data, null),
      from_client: row.from_client, from_agent: row.from_agent ?? null, to_agent: row.to_agent ?? null,
      reply_to: row.reply_to ?? null, created_at: Number(row.created_at), expires_at: row.expires_at == null ? null : Number(row.expires_at),
    };
  }

  // --- groups and subscriptions -------------------------------------------------

  insertGroup({ name, patterns, startSeq, durable, exclusive = false, createdBy, createdAt }) {
    this.db.prepare("INSERT INTO groups (name, patterns, start_seq, durable, exclusive, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(name, json(patterns), startSeq, durable ? 1 : 0, exclusive ? 1 : 0, createdBy, createdAt);
  }

  setGroupPatterns(name, patterns) { this.db.prepare("UPDATE groups SET patterns = ? WHERE name = ?").run(json(patterns), name); }

  setGroupExclusive(name, exclusive) { this.db.prepare("UPDATE groups SET exclusive = ? WHERE name = ?").run(exclusive ? 1 : 0, name); }

  group(name) {
    const row = this.db.prepare("SELECT * FROM groups WHERE name = ?").get(name);
    return row ? this.#group(row) : null;
  }

  listGroups() { return this.db.prepare("SELECT * FROM groups ORDER BY name").all().map((row) => this.#group(row)); }

  deleteGroup(name) { return Number(this.db.prepare("DELETE FROM groups WHERE name = ?").run(name).changes); }

  #group(row) {
    return { name: row.name, patterns: parse(row.patterns, []), start_seq: Number(row.start_seq), durable: Boolean(row.durable), exclusive: Boolean(row.exclusive), created_by: row.created_by, created_at: Number(row.created_at) };
  }

  insertSubscription({ id, agent, group, mode, tokenId, meta = {}, now }) {
    this.db.prepare("INSERT INTO subscriptions (id, agent, group_name, mode, token_id, meta, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, agent, group, mode, tokenId, json(meta), now, now);
  }

  updateSubscription(id, { mode, meta, now }) {
    this.db.prepare("UPDATE subscriptions SET mode = COALESCE(?, mode), meta = COALESCE(?, meta), last_seen_at = ? WHERE id = ?").run(mode ?? null, meta ? json(meta) : null, now, id);
  }

  subscription(id) {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(id);
    return row ? this.#subscription(row) : null;
  }

  subscriptionFor(agent, group) {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE agent = ? AND group_name = ?").get(agent, group);
    return row ? this.#subscription(row) : null;
  }

  subscriptions({ agent, group } = {}) {
    if (agent) return this.db.prepare("SELECT * FROM subscriptions WHERE agent = ? ORDER BY created_at").all(agent).map((row) => this.#subscription(row));
    if (group) return this.db.prepare("SELECT * FROM subscriptions WHERE group_name = ? ORDER BY created_at").all(group).map((row) => this.#subscription(row));
    return this.db.prepare("SELECT * FROM subscriptions ORDER BY created_at").all().map((row) => this.#subscription(row));
  }

  deleteSubscription(id) { return Number(this.db.prepare("DELETE FROM subscriptions WHERE id = ?").run(id).changes); }

  touchSubscription(id, now) { this.db.prepare("UPDATE subscriptions SET last_seen_at = ? WHERE id = ?").run(now, id); }

  staleSubscriptions(before) {
    return this.db.prepare("SELECT * FROM subscriptions WHERE last_seen_at < ?").all(before).map((row) => this.#subscription(row));
  }

  #subscription(row) {
    return { id: row.id, agent: row.agent, group: row.group_name, mode: row.mode, token_id: row.token_id, meta: parse(row.meta, {}), created_at: Number(row.created_at), last_seen_at: Number(row.last_seen_at) };
  }

  // --- deliveries -----------------------------------------------------------------

  // A delivery row exists for every (event, group) pair the event is meant for;
  // the broker creates them when the event is published, or when a group is
  // created with a backlog. States: pending → leased → acked | dead.

  addPending(seq, groups, now) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO deliveries (event_seq, group_name, state, attempts, updated_at) VALUES (?, ?, 'pending', 0, ?)");
    for (const group of groups) insert.run(seq, group, now);
  }

  /**
   * Events a group owes and that nobody currently holds: pending, or leased
   * with an expired lease. Events addressed to another agent are skipped.
   */
  deliverable(group, agent, now, limit) {
    // The state is asked for by name, so the delivered ones - nearly all of them - are not looked through.
    const open = this.db.prepare(`SELECT event_seq, attempts FROM deliveries
      WHERE group_name = ? AND state IN ('pending', 'leased') AND (state = 'pending' OR lease_until <= ?) ORDER BY event_seq`).all(group, now);
    const found = [];
    for (const { event_seq: seq, attempts } of open) {
      if (found.length >= limit) break;
      const event = /** @type {any} */ (this.eventBySeq(seq));
      if ((event.expires_at == null || event.expires_at > now) && (event.to_agent == null || event.to_agent === agent)) found.push({ ...event, attempts: Number(attempts ?? 0) });
    }
    return found;
  }

  pendingCount(group, now) {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM deliveries d JOIN events e ON e.seq = d.event_seq
      WHERE d.group_name = ? AND d.state IN ('pending', 'leased') AND (d.state = 'pending' OR d.lease_until <= ?) AND (e.expires_at IS NULL OR e.expires_at > ?)`).get(group, now, now)?.n ?? 0);
  }

  lease({ seq, group, subscriptionId, agent, leaseUntil, now }) {
    this.db.prepare(`INSERT INTO deliveries (event_seq, group_name, state, subscription_id, agent, attempts, lease_until, updated_at)
      VALUES (?, ?, 'leased', ?, ?, 1, ?, ?)
      ON CONFLICT (event_seq, group_name) DO UPDATE SET state = 'leased', subscription_id = excluded.subscription_id,
        agent = excluded.agent, attempts = deliveries.attempts + 1, lease_until = excluded.lease_until, updated_at = excluded.updated_at`).run(seq, group, subscriptionId, agent, leaseUntil, now);
  }

  setDeliveryState({ seq, group, state, now, leaseUntil = null }) {
    this.db.prepare(`INSERT INTO deliveries (event_seq, group_name, state, attempts, lease_until, updated_at) VALUES (?, ?, ?, 0, ?, ?)
      ON CONFLICT (event_seq, group_name) DO UPDATE SET state = excluded.state, lease_until = excluded.lease_until, updated_at = excluded.updated_at`).run(seq, group, state, leaseUntil, now);
  }

  delivery(seq, group) {
    const row = this.db.prepare("SELECT * FROM deliveries WHERE event_seq = ? AND group_name = ?").get(seq, group);
    return row ? { seq: Number(row.event_seq), group: row.group_name, state: row.state, subscription_id: row.subscription_id, agent: row.agent, attempts: Number(row.attempts), lease_until: row.lease_until == null ? null : Number(row.lease_until) } : null;
  }

  /** Active leases in a group, with the leased event's channel. */
  activeLeases(group, now) {
    return this.db.prepare(`SELECT d.event_seq, d.agent, d.subscription_id, d.lease_until, e.channel, e.id FROM deliveries d JOIN events e ON e.seq = d.event_seq
      WHERE d.group_name = ? AND d.state = 'leased' AND d.lease_until > ?`).all(group, now)
      .map((row) => ({ seq: Number(row.event_seq), event_id: row.id, channel: row.channel, agent: row.agent, subscription_id: row.subscription_id, lease_until: Number(row.lease_until) }));
  }

  extendLeases(subscriptionId, leaseUntil, now) {
    return Number(this.db.prepare("UPDATE deliveries SET lease_until = ?, updated_at = ? WHERE subscription_id = ? AND state = 'leased' AND lease_until > ?").run(leaseUntil, now, subscriptionId, now).changes);
  }

  releaseLeases(subscriptionId, now) {
    return Number(this.db.prepare("UPDATE deliveries SET lease_until = ?, updated_at = ? WHERE subscription_id = ? AND state = 'leased' AND lease_until > ?").run(now, now, subscriptionId, now).changes);
  }

  // --- blobs ------------------------------------------------------------------------

  insertBlob(blob) {
    this.db.prepare("INSERT INTO blobs (id, path, name, type, size, token_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(blob.id, blob.path, blob.name, blob.type, blob.size, blob.token_id, blob.created_at);
  }

  blob(id) {
    const row = this.db.prepare("SELECT * FROM blobs WHERE id = ?").get(id);
    return row ? { ...row, size: Number(row.size), created_at: Number(row.created_at) } : null;
  }

  /** Some of the oldest blobs created before `before`; stored as they come, so the oldest are the first. */
  oldBlobs(before) { return this.db.prepare("SELECT * FROM blobs ORDER BY rowid LIMIT 50").all().filter((row) => Number(row.created_at) < before); }
  deleteBlob(id) { this.db.prepare("DELETE FROM blobs WHERE id = ?").run(id); }

  // --- retention ----------------------------------------------------------------------

  /**
   * Remove the oldest events created before `before`, on one channel or on all; their delivery rows go with them
   * (ON DELETE CASCADE). One call stops after `budgetMs`, so requests are answered between calls however slow the
   * disk is; `done` says nothing old is left.
   *
   * Events are numbered as they come, so the oldest are the first ones: the first that is not old ends the search.
   * Searching by date read the whole table: created_at lies behind each event's data.
   */
  pruneEvents(before, { channel = null, budgetMs = 5 } = {}) {
    const oldest = this.db.prepare(`SELECT seq, created_at FROM events ${channel == null ? "" : "WHERE channel = ?"} ORDER BY seq LIMIT 1`);
    const next = () => { const row = channel == null ? oldest.get() : oldest.get(channel); return row && Number(row.created_at) < before ? row.seq : null; };
    const until = performance.now() + budgetMs;
    let seq = next();
    if (seq == null) return { pruned: 0, done: true };
    const remove = this.db.prepare("DELETE FROM events WHERE seq = ?");
    let pruned = 0;
    this.transaction(() => {
      while (seq != null) { remove.run(seq); pruned++; if (performance.now() >= until) break; seq = next(); }
    });
    return { pruned, done: seq == null };
  }

  /** Give the space of removed events back to the disk. Rewrites the file: only with no broker running. */
  compact() { this.db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"); }
}
