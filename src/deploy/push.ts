// Deploy: pushes a commit of AutoCraft's own repository to the production bare repo. Its post-receive hook
// (deploy/post-receive, then deploy/hook.sh from the pushed commit) builds the release and restarts the service.
// The push never forces: production's main must be an ancestor of the commit, else git refuses and nothing changes.
import type { Db } from "../db/index.ts";
import { loadAcceptedMainSha } from "../data/merge/index.ts";
import { envVar } from "../env.ts";
import { exec, failReason } from "../github/exec.ts";
import { Git, fixupDir } from "../github/git.ts";
import { knownOwner } from "../owners.ts";

/** The repository this service deploys: its repo name in the tracked repos (`storytold/autocraft`). */
export const DEPLOY_REPO = "autocraft";
/** The branch whose pushes the production hook deploys (deploy/post-receive, AUTOCRAFT_BRANCH). */
export const DEPLOY_BRANCH = "main";
/** A full commit id: 40 hex digits, or 64 for SHA-256 repositories. */
export const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A deploy that is refused before anything is pushed; the message says why. */
export class DeployRefused extends Error {}
/** git refused or failed the push itself, after `onPush` ran. */
export class PushRefused extends DeployRefused {}

/**
 * An ssh remote: `ssh://[user@]host[:port]/path` or `[user@]host:path`. Only such a remote can deploy. The push runs inside the
 * dashboard (MCP is served there), whose systemd unit keeps `<root>/repo.git` and `<root>/releases` read-only and sets
 * NoNewPrivileges, and the post-receive hook of a local repository would inherit that sandbox: it could neither write the
 * pushed objects, nor check out a release, nor restart the units. Through ssh the hook runs in the remote's own session.
 */
export function isSshRemote(remote: string): boolean {
  if (remote.startsWith("-")) return false;
  if (remote.startsWith("ssh://")) return remote.length > "ssh://".length;
  return /^(?:[\w.-]+@)?[\w.-]+:(?![:/])[^\s]/.test(remote);
}

/** The production remote, a path or URL of the bare repo: AUTOCRAFT_DEPLOY_REMOTE. Null when unset or blank. */
export function deployRemote(env: NodeJS.ProcessEnv = process.env): string | null {
  return envVar("DEPLOY_REMOTE", env)?.trim() || null;
}

/** main's head as the merge train last accepted it (merge_repo_state.main_sha): what the service knows of main. Null when it knows none yet. */
export async function knownMainHead(db: Db): Promise<string | null> {
  return loadAcceptedMainSha(db, DEPLOY_REPO);
}

/**
 * Pushes `commit` (default: main's last accepted head) to `remote`'s main. Explicit commits must be on the first-parent
 * history of that accepted head. Returns the commit pushed, or throws DeployRefused if eligibility cannot be proved (PushRefused
 * when git itself refused). `onPush` runs right before the push: the push returns only when the remote's hook has ended, and the
 * hook restarts the dashboard, the process waiting here, so whatever must be recorded about a deploy is recorded before.
 */
export async function pushDeploy(db: Db, commit: string | null, remote: string, onPush?: (sha: string) => Promise<void>): Promise<string> {
  if (!isSshRemote(remote)) throw new DeployRefused("the deploy remote must be an ssh remote (ssh://host/path or user@host:path): a path on this host is read-only for the dashboard, which runs the push, and its hook could not build or restart anything from there");
  const accepted = await knownMainHead(db);
  if (!accepted || !FULL_COMMIT.test(accepted)) throw new DeployRefused("the service does not know an accepted main commit yet");
  const sha = commit ?? accepted;
  if (!FULL_COMMIT.test(sha)) throw new DeployRefused("the requested commit must be a full commit id");
  const owner = knownOwner(DEPLOY_REPO);
  if (!owner) throw new DeployRefused(`the service does not track ${DEPLOY_REPO}, so it cannot fetch its commits`);
  const git = new Git(exec, fixupDir(), DEPLOY_REPO);
  if (!(await git.fetchCommit(owner, DEPLOY_REPO, accepted))) throw new DeployRefused("the accepted main commit is unavailable");
  if (sha !== accepted) {
    // Count back from the accepted tip, then resolve that first-parent position. Merely
    // checking ancestry would include the second-parent history of merged PRs.
    const distance = await git.git(["rev-list", "--first-parent", "--count", `${sha}..${accepted}`]);
    const steps = distance.stdout.trim();
    const onMain = distance.code === 0 && /^\d+$/.test(steps)
      && (await git.git(["rev-parse", "--verify", `${accepted}~${steps}`])).stdout.trim() === sha;
    if (!onMain) throw new DeployRefused("the requested commit is not on accepted main history");
  }
  // No `+` in the refspec: git refuses a push that is not a fast-forward, so nothing is ever forced.
  await onPush?.(sha);
  const r = await git.git(["push", "--quiet", remote, `${sha}:refs/heads/${DEPLOY_BRANCH}`]);
  if (r.code !== 0) throw new PushRefused(`the push of ${sha} was refused: ${failReason(r)}`);
  return sha;
}
