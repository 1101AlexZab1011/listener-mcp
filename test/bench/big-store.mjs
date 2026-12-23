// F245: a made-up broker database of the size and shape a busy month leaves - for the tests (small) and for
// test/bench/f245-big-store.mjs (600 MB). Nothing in it is real: channels, agents and texts are generated.
//
// Shape: about half the events are GUI commands and their results on one channel, and hold three quarters of the
// bytes; the rest is spread over chats, session notices and device channels, some of them rare and old.
import { randomBytes } from "node:crypto";
import { Store } from "../../src/broker/store.mjs";

export const DAY = 86_400_000;
export const GUI = "mail/gui/commands";
export const RARE = "mail/workspace/sessions";

/**
 * Fill a new database at `path` with `events` events over the last `days` days.
 * @returns {{ groups: string[], chats: string[] }}
 */
export function fillStore(path, { events = 200_000, days = 30, chats = 150, resultBytes = 9_000, chatBytes = 700, now = Date.now() } = {}) {
  const store = new Store(path);
  const chatNames = Array.from({ length: chats }, (_, i) => `mail/chat/session-${String(i).padStart(3, "0")}`);
  const groups = [["mail-gui", ["mail/gui/**"]], ["mail-host", ["mail/workspace/**"]], ...chatNames.slice(0, 40).map((name, i) => [`mail-chat-${i}`, [name]])];
  // An agent that left: its group still owes it the last few dozen messages of its chat.
  groups.push(["agent-gone", [chatNames[0]]]);
  const filler = randomBytes(256 * 1024).toString("base64");
  const text = (bytes, i) => { const at = (i * 7919) % Math.max(1, filler.length - bytes); return filler.slice(at, at + bytes); };
  const start = now - days * DAY + 60_000;
  const step = (days * DAY - 120_000) / events;
  store.transaction(() => {
    for (const [name, patterns] of groups) store.insertGroup({ name, patterns, startSeq: 0, durable: true, createdBy: "bench", createdAt: start });
  });
  let command = null;
  const batch = 2_000;
  for (let from = 0; from < events; from += batch) {
    store.transaction(() => {
      for (let i = from; i < Math.min(from + batch, events); i++) {
        const at = Math.round(start + i * step);
        const base = { id: `evt_made_up_${String(i).padStart(9, "0")}`, from_client: "bench", created_at: at };
        const kind = i % 4;
        let event, owed = [], state = "acked";
        if (kind === 0) { event = { ...base, channel: GUI, type: "command", data: { command: "gui.snapshot", args: { n: i } }, expires_at: at + 120_000 }; command = event.id; owed = ["mail-gui"]; }
        else if (kind === 1) event = { ...base, channel: GUI, type: "reply", reply_to: command, data: { ok: true, result: text(resultBytes, i) } };
        // A session notice is rare, and none has come for ten days.
        else if (i % 1_002 === 2 && at < now - 10 * DAY) { event = { ...base, channel: RARE, type: "message", data: { text: "made up" } }; owed = ["mail-host"]; }
        else {
          const chat = (i * 31) % chats;
          event = { ...base, channel: i % 40 === 3 ? `mail/devices/made-up-${i % 5}/commands` : chatNames[chat], type: "message", from_agent: `claude:made-up-${chat}`, data: { text: text(chatBytes, i) }, expires_at: i % 40 === 3 ? at + 120_000 : null };
          if (event.channel === chatNames[0] && i > events - 50 * chats) { owed = ["agent-gone"]; state = "pending"; }
          else if (chat < 40) owed = [`mail-chat-${chat}`];
        }
        const seq = store.insertEvent(event);
        store.addPending(seq, owed, at);
        if (state === "acked") for (const group of owed) store.setDeliveryState({ seq, group, state: "acked", now: at });
      }
    });
  }
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  store.close();
  return { groups: groups.map(([name]) => name), chats: chatNames };
}
