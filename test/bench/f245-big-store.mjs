// F245: how long the broker answers nobody, on a made-up 600 MB database. Not part of `npm test`; needs 1.3 GB of disk.
//
//   node test/bench/f245-big-store.mjs [--src <another checkout's src>] [--db <a database made before>] [--dir <where>]
//
// A broker in a process of its own runs on a copy of the database. Another process asks /v1/health every 50 ms while
// history, catch-up, presence and the clean-up run, and reports the longest wait for each. On Windows the copy is put
// out of the file cache first, so the first reads come from the disk, as on a computer short of memory.
import { fork, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const self = fileURLToPath(import.meta.url);
const { values } = parseArgs({ options: { src: { type: "string", default: resolve(self, "../../../src") }, db: { type: "string" }, dir: { type: "string", default: tmpdir() }, broker: { type: "string" } } });
const load = (file) => import(pathToFileURL(join(resolve(values.src), file)).href);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

if (values.broker) {
  const { startBroker } = await load("broker/index.mjs");
  const { defaultConfig } = await load("config.mjs");
  const started = performance.now();
  const broker = await startBroker({ config: defaultConfig(), database: values.broker, port: 0 });
  process.send({ url: broker.url, token: broker.adminToken, startMs: performance.now() - started });
  process.on("message", async (what) => {
    if (what === "close") { await broker.close(); process.exit(0); }
    broker.bus.sweep();
    const { pruned } = (await broker.bus.prune?.()) ?? {};
    process.send({ swept: true, pruned });
  });
} else {
  const { fillStore, RARE } = await import("./big-store.mjs");
  const dir = mkdtempSync(join(values.dir, "listener-mcp-bench-"));
  const db = join(dir, "broker.db");
  try {
    if (values.db && existsSync(values.db)) copyFileSync(values.db, db); else fillStore(db);
    console.log(`${(statSync(db).size / 1e6).toFixed(0)} MB, broker from ${values.src}`);
    uncache(db);
    const child = fork(self, ["--src", values.src, "--broker", db], { env: { ...process.env, LISTENER_MCP_HOME: dir }, windowsHide: true });
    const message = () => new Promise((done) => child.once("message", done));
    const { url, token, startMs } = await message();
    console.log(`start: ${startMs.toFixed(0)} ms`);
    const get = async (path) => { const answer = await fetch(url + path, { headers: { authorization: `Bearer ${token}`, connection: "close" } }); if (!answer.ok) throw new Error(`${path}: ${answer.status}`); return answer.json(); };
    const events = (query) => get(`/v1/events?${new URLSearchParams(query)}`);
    const last = String(Number.MAX_SAFE_INTEGER);
    const run = {
      // What the computer itself adds: the waits with the broker doing nothing.
      "nothing at all, for a minute": () => sleep(process.env.BENCH_QUICK ? 1 : 60_000),
      "history of a rare channel": () => events({ channel: RARE, before: last, limit: "1" }),
      "history of one chat": () => events({ channel: "mail/chat/session-007", before: last, limit: "50" }),
      "history of all chats, a full page": () => events({ channel: "mail/chat/**", before: last, limit: "500" }),
      "catch-up of all chats": () => events({ channel: "mail/chat/**", after: "100000", limit: "500" }),
      "history of screen commands": () => events({ channel: "mail/gui/**", before: last, limit: "100" }),
      presence: () => get("/v1/presence?channel=mail/**"),
      "the clean-up, and all of these meanwhile": async () => { const swept = message(); child.send("sweep"); let on = true; swept.then(() => { on = false; }); do { for (const [name, one] of Object.entries(run)) if (!/^(the clean-up|nothing)/.test(name)) await one(); } while (on); return swept; },
    };
    for (const [name, fn] of Object.entries(run)) {
      let on = true;
      let waits = [];
      const asking = [];
      const poll = (async () => { while (on) { const at = performance.now(); asking.push(fetch(`${url}/v1/health`, { headers: { connection: "close" } }).then((a) => a.arrayBuffer()).then(() => { waits.push(performance.now() - at); })); await sleep(50); } })();
      await sleep(120);
      waits = [];
      const at = performance.now();
      const result = await fn();
      const took = performance.now() - at;
      on = false;
      await poll; await Promise.all(asking);
      waits.sort((a, b) => b - a);
      console.log(`${name.padEnd(42)} took ${took.toFixed(0).padStart(6)} ms, longest wait for /v1/health ${(waits[0] ?? 0).toFixed(0).padStart(6)} ms (${waits.filter((ms) => ms >= 100).length} of ${waits.length} asked took 100 ms or more)${result?.pruned == null ? "" : `, ${result.pruned} removed`}`);
    }
    child.send("close");
    await new Promise((done) => child.once("exit", done));
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
}

/** Windows forgets a file's cached pages when it is opened unbuffered with nobody else holding it. */
function uncache(path) {
  if (process.platform !== "win32") return;
  const script = `Add-Type 'using System;using System.Runtime.InteropServices;public class K{[DllImport("kernel32.dll",CharSet=CharSet.Unicode)]public static extern IntPtr CreateFileW(string n,uint a,uint s,IntPtr q,uint c,uint f,IntPtr t);[DllImport("kernel32.dll")]public static extern bool CloseHandle(IntPtr h);}'; [void][K]::CloseHandle([K]::CreateFileW($env:BENCH_FILE,2147483648,0,[IntPtr]::Zero,3,0x20000000,[IntPtr]::Zero))`;
  spawnSync("powershell", ["-NoProfile", "-Command", script], { windowsHide: true, env: { ...process.env, BENCH_FILE: path } });
}
