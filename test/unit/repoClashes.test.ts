import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { Repo } from '../../src/diversion/repo';

const ME = 'dv.u.me';
const logger = { error() {}, warn() {}, info() {}, debug() {} };

const daemon = {
  diversionHome: path.join(os.tmpdir(), 'dv-no-credentials-fixture'),
  async coreToken() { return { AccessToken: 'tok', ExpiresAt: Math.floor(Date.now() / 1000) + 3600 }; },
  async workspaces() { return {}; },
} as never;

const identity = (accountId?: string) => ({
  workspaceId: 'dv.ws.here', workspacePath: '/tmp/ws', repoId: 'dv.repo.r', repoName: 'r',
  branchId: 'dv.branch.1', branchName: 'main', commitId: 'dv.commit.1',
  paused: false, readOnly: false, tier: '',
  ...(accountId ? { accountId } : {}),
});

/**
 * Shaped like the live payload that exposed the bug: one of the user's own
 * abandoned workspaces reporting mass deletes, their own active second
 * workspace, and a single real teammate.
 */
function stubOtherStatuses() {
  const status = (ws: string, author: string, id: string, st: number) =>
    ({ workspace_id: ws, status: st, author: { id, full_name: author }, mtime: 1780075070 });
  const fn = vi.fn(async () => ({
    ok: true, status: 200, async text() { return ''; },
    async json() {
      return {
        statuses: [
          { path: 'Content/Old.uasset', file_statuses: [status('dv.ws.abandoned', 'Montana', ME, 4)] },
          { path: 'Content/Other.uasset', file_statuses: [status('dv.ws.laptop', 'Montana', ME, 3)] },
          { path: 'Source/Pose.cpp', file_statuses: [status('dv.ws.jerome', 'Jerome', 'dv.u.jerome', 3)] },
        ],
      };
    },
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe('Repo.clashingEdits', () => {
  // One abandoned workspace of the user's own produced 4,192 phantom clashes
  // in a solo repo — every file badged as "being edited by" themselves.
  it("excludes the user's own other workspaces and keeps teammates", async () => {
    stubOtherStatuses();
    const clashes = await new Repo(daemon, identity(ME), undefined, logger).clashingEdits();
    expect(clashes.map((c) => c.author)).toEqual(['Jerome']);
  });

  // Without the account ID every one of the user's workspaces reads as a
  // teammate, so the honest answer is "can't tell" — not a flood.
  it('reports nothing, and does not ask, when identity is unknown', async () => {
    const fn = stubOtherStatuses();
    expect(await new Repo(daemon, identity(), undefined, logger).clashingEdits()).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it('does not cache the identity-unknown answer', async () => {
    stubOtherStatuses();
    const id = identity();
    const repo = new Repo(daemon, id, undefined, logger);
    expect(await repo.clashingEdits()).toEqual([]);
    // The daemon supplies the account ID on the next identity refresh.
    (id as { accountId?: string }).accountId = ME;
    expect((await repo.clashingEdits()).map((c) => c.author)).toEqual(['Jerome']);
  });
});
