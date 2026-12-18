// set_discord_channel sets a channel's switch through the admin handler: the flag round-trips and each change is audited with via mcp.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { saveChannels } from "../src/data/discord/index.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "mcp-discord-channel-"));
const dbs: Db[] = [];
after(async () => {
  for (const d of dbs) await d.close();
  rmSync(dir, { recursive: true, force: true });
});

const GUILD = "100000000000000001", CHANNEL = "100000000000000002";

/** A database of its own with the channel reported by the bot, so its switches can be set. */
async function scene(): Promise<Db> {
  const d = await connectDb(join(dir, `d${dbs.length}.db`));
  dbs.push(d);
  await saveChannels(d, [{ channelId: CHANNEL, guildId: GUILD, guildName: "Server", name: "status", viewable: true }]);
  return d;
}

const env = (db: Db, login: string, role: Role): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_discord_channel", arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
const flag = async (db: Db): Promise<unknown> => {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("discord_channels").select("alerts").where("channel_id", "=", CHANNEL)))?.alerts;
};
const audits = (db: Db, action: string) => {
  const q = queryDb(db);
  return q.all(q.k.selectFrom("audit").select(["login", "details"]).where("action", "=", action));
};

test("set_discord_channel alerts round-trips and each change is audited with via mcp", async () => {
  const db = await scene();
  const op = env(db, "olive", "operator");
  const on = await call(op, { channel_id: CHANNEL, alerts: true });
  assert.equal(on.result.isError, undefined, on.result.content[0]?.text);
  assert.ok(Number(await flag(db)) > 0, "the flag is on after true");
  const onRows = await audits(db, "discord-alert-channel");
  assert.equal(onRows.length, 1);
  assert.equal(onRows[0]!.login, "olive");
  assert.match(String(onRows[0]!.details), /"via":"mcp"/);

  const off = await call(op, { channel_id: CHANNEL, alerts: false });
  assert.equal(off.result.isError, undefined, off.result.content[0]?.text);
  assert.equal(Number(await flag(db)), 0, "the flag is off after false");
  assert.equal((await audits(db, "discord-unalert-channel")).length, 1);
});

test("set_discord_channel is refused to a maintainer and changes nothing", async () => {
  const db = await scene();
  const r = await call(env(db, "mia", "maintainer"), { channel_id: CHANNEL, alerts: true });
  assert.equal(r.result.isError, true);
  assert.equal(Number(await flag(db)), 0);
  assert.equal((await audits(db, "discord-alert-channel")).length, 0);
});
