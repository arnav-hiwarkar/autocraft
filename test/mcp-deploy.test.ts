// The deploy tool pushes a chosen commit of AutoCraft to the production remote, or refuses and changes nothing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { handleMcp, type McpEnv } from "../src/dash/mcp/index.ts";
import type { Role } from "../src/dash/types.ts";
import { fixupDir } from "../src/github/git.ts";
import type { Db } from "../src/db/index.ts";
import { queryDb } from "../src/db/query-db.ts";
import { trackRepo } from "../src/repos.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "mcp-deploy-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Set before any call: the cache of AutoCraft's commits is the fixup directory, and the remote is read per call.
process.env.AUTOCRAFT_FIXUP_DIR = join(dir, "fixups");
const savedRemote = process.env.AUTOCRAFT_DEPLOY_REMOTE;
after(() => {
  if (savedRemote === undefined) delete process.env.AUTOCRAFT_DEPLOY_REMOTE;
  else process.env.AUTOCRAFT_DEPLOY_REMOTE = savedRemote;
});

const git = (gitDir: string, ...args: string[]): string =>
  execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();

/** A commit with the empty tree, on `parent` when given, in the bare repository `gitDir`. */
const commit = (gitDir: string, message: string, parent?: string): string =>
  git(gitDir, "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", ...(parent ? ["-p", parent] : []), "-m", message);

const initBare = (path: string): string => {
  execFileSync("git", ["init", "--bare", "--quiet", path]);
  return path;
};

/** The cache of AutoCraft's commits (what deploy reads from) and a fresh production remote, each a bare repository. */
function repos(name: string): { cache: string; prod: string } {
  const cache = join(fixupDir(), "autocraft");
  mkdirSync(fixupDir(), { recursive: true });
  if (!existsSync(join(cache, "HEAD"))) initBare(cache);
  return { cache, prod: initBare(join(dir, name, "prod.git")) };
}

const dbs: Db[] = [];
after(async () => {
  for (const d of dbs) await d.close();
});
/** A database of its own (each test starts from no audit rows), tracking storytold/autocraft. */
async function scene(): Promise<Db> {
  const d = await connectDb(join(dir, `d${dbs.length}.db`));
  dbs.push(d);
  await trackRepo(d, "op", "storytold/autocraft");
  return d;
}

const env = (db: Db, login: string, role: Role): McpEnv => ({
  db, baseUrl: null, credential: "connector", canAnswer: true, expensive: () => 0, commandItems: () => 0,
  user: async () => ({ login, role, canWrite: async () => true, canRead: async () => true }) as never,
});
const call = (e: McpEnv, args: unknown) => handleMcp(e, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "deploy", arguments: args } }) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;
const auditRows = (db: Db) => queryDb(db).all(queryDb(db).k.selectFrom("audit").select(["login", "target", "details"]).where("action", "=", "deploy-push"));
const acceptMain = async (db: Db, sha: string) => {
  const q = queryDb(db);
  await q.run(q.k.insertInto("merge_repo_state").values({ repo: "autocraft", batch_size: 1, updated_at: new Date().toISOString(), main_sha: sha }));
};

test("deploy pushes the named commit to the production main, and audits it", async () => {
  const db = await scene();
  const { cache, prod } = repos("push");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  const sha = commit(cache, "release");
  await acceptMain(db, commit(cache, "accepted tip", sha));
  const r = await call(env(db, "olive", "operator"), { commit: sha });
  assert.equal(r.result.isError, undefined, r.result.content[0]?.text);
  assert.equal(git(prod, "rev-parse", "refs/heads/main"), sha);
  assert.match(r.result.content[0]!.text, new RegExp(sha));
  const rows = await auditRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.login, "olive");
  assert.match(String(rows[0]!.details), new RegExp(sha));
});

test("deploy without a configured remote is refused, and pushes nothing", async () => {
  const db = await scene();
  const { cache, prod } = repos("no-remote");
  delete process.env.AUTOCRAFT_DEPLOY_REMOTE;
  const sha = commit(cache, "release");
  const r = await call(env(db, "olive", "operator"), { commit: sha });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0]!.text, /AUTOCRAFT_DEPLOY_REMOTE/);
  assert.equal(await auditRows(db).then((rows) => rows.length), 0);
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
});

test("deploy refuses a commit argument that is not a full commit id before any git call", async () => {
  const db = await scene();
  const { prod } = repos("bad-arg");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  for (const bad of ["main", "4b825dc", "4B825DC642CB6EB9A060E54BF8D69288FBEE4904", "--force"]) {
    const r = await call(env(db, "olive", "operator"), { commit: bad });
    assert.equal(r.result.isError, true, bad);
    assert.match(r.result.content[0]!.text, /full commit id/);
  }
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
});

test("deploy never forces: a commit that is not ahead of production's main is refused and main is kept", async () => {
  const db = await scene();
  const { cache, prod } = repos("no-force");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  const older = commit(cache, "older accepted commit");
  const first = commit(cache, "first deployed", older);
  await acceptMain(db, first);
  assert.equal((await call(env(db, "olive", "operator"), { commit: first })).result.isError, undefined);
  const r = await call(env(db, "olive", "operator"), { commit: older });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0]!.text, /refused/);
  assert.equal(git(prod, "rev-parse", "refs/heads/main"), first);
  assert.equal((await auditRows(db)).length, 1, "only the push that happened is audited");
});

test("deploy with no commit pushes main's head the service knows", async () => {
  const db = await scene();
  const { cache, prod } = repos("default");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  const known = commit(cache, "known head");
  await acceptMain(db, known);
  const r = await call(env(db, "olive", "operator"), {});
  assert.equal(r.result.isError, undefined, r.result.content[0]?.text);
  assert.equal(git(prod, "rev-parse", "refs/heads/main"), known);
});

test("deploy waits until the service has an accepted main head", async () => {
  const db = await scene();
  const { cache, prod } = repos("unknown-main");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  const sha = commit(cache, "release candidate");
  const r = await call(env(db, "olive", "operator"), { commit: sha });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0]!.text, /accepted main commit/);
  assert.equal((await auditRows(db)).length, 0);
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
});

test("deploy is refused to a maintainer, and pushes nothing", async () => {
  const db = await scene();
  const { cache, prod } = repos("maintainer");
  process.env.AUTOCRAFT_DEPLOY_REMOTE = prod;
  const sha = commit(cache, "release");
  const r = await call(env(db, "mia", "maintainer"), { commit: sha });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0]!.text, /only operators deploy/);
  assert.throws(() => git(prod, "rev-parse", "--verify", "refs/heads/main"));
});
