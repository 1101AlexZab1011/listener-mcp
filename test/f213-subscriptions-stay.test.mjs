// F213: an agent's subscription stays until the agent detaches.
//
// What removed them: the broker's sweep (every 5 minutes) deleted a subscription not seen for 6 hours unless a wait was
// parked on it at that moment - and a parked wait never refreshed "seen". A Claude Code session waits in its Stop hook
// for as long as nothing happens; overnight that is hours. When its wait ended without an event (the person starts a
// turn, the app restarts: the hook is killed), the subscription looked 6+ hours idle with no waiter, and the next sweep
// deleted it before the next hook re-armed. The next hook found nothing, exited 0, and the agent went silent.
//
// Now a wait counts as seen until it ends, a subscription idle with no session waiting is kept for the retention
// period (limits.subscription_idle_ms), and a session whose subscription is gone anyway re-attaches by itself from
// what it attached to (attachments.json in its home), unless it detached.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { testBroker, sleep } from "./helpers.mjs";
import { saveCredential } from "../src/config.mjs";
import { ListenerClient } from "../src/client.mjs";

const cli = fileURLToPath(new URL("../bin/listener-mcp.mjs", import.meta.url));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("a subscription whose long wait ended is not swept, and one idle with nobody waiting stays for the retention period", async (t) => {
  const env = await testBroker();
  t.after(() => env.close());
  const agent = await env.client("agent", ["subscribe:mail/**", "publish:mail/**", "read:mail/**"]);
  let now = Date.now();
  env.broker.bus.now = () => now;
  const held = async () => (await env.admin.subscriptions({ agent: "claude:night" })).length;

  const { subscription } = await agent.attach({ agent: "claude:night", group: "mail-chat", channels: ["mail/chat/*"], mode: "wake" });
  // The session waits all night in its Stop hook.
  const abort = new AbortController();
  const waiting = agent.next(subscription.id, { waitMs: 120_000, signal: abort.signal }).catch(() => null);
  await sleep(150);
  now += 7 * HOUR;
  env.broker.bus.sweep();
  assert.equal(await held(), 1, "kept while it waits");
  // Morning: the person starts a turn, so the hook is killed and the wait ends with no event.
  abort.abort();
  await waiting;
  await sleep(150);
  env.broker.bus.sweep();
  assert.equal(await held(), 1, "kept after its wait ended: it was there all night");

  // Its app closed for a week: still there when it comes back.
  now += 7 * DAY;
  env.broker.bus.sweep();
  assert.equal(await held(), 1, "kept for a week with nobody waiting");
  // Past the retention period nobody comes back for it: only then is it removed.
  now += 30 * DAY;
  env.broker.bus.sweep();
  assert.equal(await held(), 0, "a session gone longer than the retention period is removed");
});

function run(args, { env, input, cwd }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input ? JSON.stringify(input) : "");
  });
}

test("a session whose subscription is gone anyway re-attaches by itself when it next listens; one that detached does not", async (t) => {
  const env = await testBroker();
  const project = await mkdtemp(join(tmpdir(), "listener-mcp-f213-"));
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close().catch(() => {}); await env.close(); await rm(project, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  const processEnv = { ...env.env, LISTENER_MCP_URL: env.broker.url };
  const { token } = await env.admin.createToken({ name: "proj-agent", scopes: ["subscribe:app/**", "publish:app/**", "read:app/**"] });
  await saveCredential("proj-agent", token, processEnv);
  await writeFile(join(project, ".listener-mcp.json"), JSON.stringify({ version: 1, credential: "proj-agent" }));
  const agentClient = new ListenerClient({ url: env.broker.url, token });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env: processEnv, cwd: project, stderr: "pipe" });
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await mcp.connect(transport);
  clients.push(mcp);
  const call = async (name, args) => { const result = await mcp.callTool({ name, arguments: args }); assert.ok(!result.isError, result.content[0].text); return result.content[0].text; };

  // The session attaches to the chat, as an agent does with listener_attach.
  await call("listener_attach", { session: "claude:r1", group: "app-chat", channels: ["app/chat/*"] });
  assert.equal((await agentClient.subscriptions({ agent: "claude:r1" })).length, 1);
  // Its subscription is removed behind its back (as the old sweep did).
  env.broker.bus.sweep({ subscriptionIdleMs: -1 });
  assert.equal((await agentClient.subscriptions({ agent: "claude:r1" })).length, 0, "gone");

  // Its listener re-arms: it notices, attaches again to what it had, and hears the next message.
  const hook = run(["hook", "stop", "--host", "claude", "--budget", "20"], { env: processEnv, cwd: project, input: { session_id: "r1", cwd: project } });
  await sleep(1500);
  const back = await agentClient.subscriptions({ agent: "claude:r1" });
  assert.deepEqual(back.map((sub) => sub.group), ["app-chat"], "attached again, to the same group");
  await env.admin.publish({ channel: "app/chat/default", data: { text: "are you still there?" } });
  const woke = await hook;
  assert.equal(woke.code, 2, woke.stderr);
  assert.match(woke.stderr, /are you still there\?/);
  const first = woke.stderr.match(/id (evt_\S+)/)[1];
  await call("listener_ack", { session: "claude:r1", event_ids: [first] });

  // listener_wait (hosts that poll) does the same.
  env.broker.bus.sweep({ subscriptionIdleMs: -1 });
  const polled = call("listener_wait", { session: "claude:r1", wait_seconds: 10 });
  await sleep(1500);
  await env.admin.publish({ channel: "app/chat/default", data: { text: "and now?" } });
  assert.match(await polled, /and now\?/);

  // One that detached stays detached: its listener does not attach it again.
  assert.match(await call("listener_detach", { session: "claude:r1" }), /Detached from app-chat/);
  const quiet = await run(["hook", "stop", "--host", "claude", "--budget", "3"], { env: processEnv, cwd: project, input: { session_id: "r1", cwd: project } });
  assert.equal(quiet.code, 0);
  assert.equal(quiet.stderr, "");
  assert.equal((await agentClient.subscriptions({ agent: "claude:r1" })).length, 0, "not attached again after a detach");
  const remembered = JSON.parse(await readFile(join(env.home, "attachments.json"), "utf8").catch(() => "{}"));
  assert.deepEqual(remembered.sessions?.["claude:r1"] ?? [], [], "nothing kept for it");
});
