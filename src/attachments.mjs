// F213: what each session attached to, so a session whose subscription is gone anyway attaches again by itself instead
// of going silent. Kept in the user's listener-mcp home (attachments.json): per agent id, each group it attached to with
// the credential that holds it, the group's channels, the session's mode and whether the group is exclusive - never a
// token. An attach adds its group; a detach (the agent's, or the CLI's) removes it first, so a session that detached
// stays detached. A session not heard of for the retention period is dropped from the file.
//
// The broker keeps a subscription until its agent detaches (bus.mjs sweep), so this is the second line: a broker that
// lost its database, or an older broker that still swept sessions after 6 hours.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { files } from "./config.mjs";

const KEEP_MS = 30 * 86_400_000;
const MAX_SESSIONS = 500;

const pathOf = (env) => join(files(env).configDir, "attachments.json");

async function read(env) {
  try {
    const value = JSON.parse(await readFile(pathOf(env), "utf8"));
    return { version: 1, sessions: value?.sessions && typeof value.sessions === "object" && !Array.isArray(value.sessions) ? value.sessions : {} };
  } catch { return { version: 1, sessions: {} }; }
}

let queue = Promise.resolve();
/** Read, change and write the file, one change at a time in this process (a temporary file, then a rename). */
function change(env, update) {
  const next = queue.then(async () => {
    const value = await read(env);
    update(value.sessions);
    const now = Date.now();
    const kept = Object.entries(value.sessions)
      .filter(([, entries]) => Array.isArray(entries) && entries.length && entries.some((entry) => now - Date.parse(entry.at ?? 0) < KEEP_MS))
      .sort(([, a], [, b]) => Math.max(...b.map((entry) => Date.parse(entry.at ?? 0))) - Math.max(...a.map((entry) => Date.parse(entry.at ?? 0))))
      .slice(0, MAX_SESSIONS);
    const dir = files(env).configDir;
    await mkdir(dir, { recursive: true });
    const temporary = `${pathOf(env)}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, sessions: Object.fromEntries(kept) }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, pathOf(env));
  });
  queue = next.catch(() => {});
  return next;
}

/** An attach succeeded: keep what it was (`credential` is the identity's name, as agentIdentities names it). */
export function rememberAttach(agent, { credential, group, channels, mode, exclusive }, env = process.env) {
  if (!agent || !credential || !group) return Promise.resolve();
  return change(env, (sessions) => {
    const entries = (sessions[agent] ?? []).filter((entry) => entry.group !== group);
    entries.push({ credential, group, channels: Array.isArray(channels) ? channels : [], mode: mode ?? null, ...(exclusive != null ? { exclusive: Boolean(exclusive) } : {}), at: new Date().toISOString() });
    sessions[agent] = entries;
  }).catch(() => {});
}

/** A detach: forget one group, or every group (`group` null), so the session is not attached again. */
export function forgetAttach(agent, group = null, env = process.env) {
  if (!agent) return Promise.resolve();
  return change(env, (sessions) => {
    const entries = group ? (sessions[agent] ?? []).filter((entry) => entry.group !== group) : [];
    if (entries.length) sessions[agent] = entries; else delete sessions[agent];
  }).catch(() => {});
}

/** What a session attached to and has not detached from. */
export async function attachmentsOf(agent, env = process.env) {
  return (await read(env)).sessions[agent] ?? [];
}

/**
 * Attach `agent` again to each group it attached to and no longer holds, with the same credential (one of
 * `identities`, agentIdentities). Answers the groups attached again. A group it cannot have now (an exclusive one taken
 * by another session, a broker that is down) is tried again next time; one it detached from is never tried.
 */
export async function reattach(agent, { identities, env = process.env }) {
  const remembered = await attachmentsOf(agent, env);
  const again = [];
  for (const entry of remembered) {
    const identity = identities.find((one) => one.name === entry.credential);
    if (!identity) continue;
    const held = await identity.client.subscriptions({ agent }).catch(() => null);
    if (!held || held.some((sub) => sub.group === entry.group)) continue;
    try {
      await identity.client.attach({ agent, group: entry.group, channels: entry.channels?.length ? entry.channels : undefined, from: "now", ...(entry.mode ? { mode: entry.mode } : {}), ...(entry.exclusive != null ? { exclusive: entry.exclusive } : {}) });
      again.push(entry.group);
    } catch { /* not now: the next wait tries again */ }
  }
  return again;
}
