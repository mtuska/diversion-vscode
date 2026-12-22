import { afterEach, describe, expect, it, vi } from 'vitest';
import { Repo } from '../../src/diversion/repo';
import { runDv, runDvOrThrow } from '../../src/diversion/cli';

vi.mock('../../src/diversion/cli', () => {
  const ok = async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null });
  return { runDv: vi.fn(ok), runDvOrThrow: vi.fn(ok) };
});

const logger = { error() {}, warn() {}, info() {}, debug() {} };

function repo(daemon: unknown = {}) {
  return new Repo(daemon as never, {
    workspaceId: 'dv.ws.w', workspacePath: '/tmp/ws', repoId: 'dv.repo.r', repoName: 'r',
    branchId: 'dv.branch.1', branchName: 'main', commitId: 'dv.commit.1',
    paused: false, readOnly: false,
  }, undefined, logger);
}

const lastArgs = (fn: unknown) => vi.mocked(fn as typeof runDv).mock.lastCall?.[0];

afterEach(() => vi.clearAllMocks());

describe('Repo dv arguments', () => {
  it('asks for every lock, since dv lists 100 by default', async () => {
    await repo().listLocks();
    expect(lastArgs(runDvOrThrow)).toEqual(['lock', '-n', '100000']);
  });

  it('separates the web UI from the desktop app', async () => {
    await repo().openInWeb();
    expect(lastArgs(runDv)).toEqual(['view', '--web']);
    await repo().openInApp();
    expect(lastArgs(runDv)).toEqual(['view']);
  });

  it('passes a review title that matches a sub-command as a title', async () => {
    await repo().createReview('view', 'why', 'main', '@slothbot,a@example.com');
    expect(lastArgs(runDvOrThrow)).toEqual([
      'review', 'create', '--title', 'view', '--base', 'main', '--body', 'why',
      '--reviewer', '@slothbot,a@example.com',
    ]);
  });

  it('passes the merge strategy and cherry-pick flag', async () => {
    await repo().merge('feature', 'ai', true);
    expect(lastArgs(runDvOrThrow)).toEqual(
      ['merge', 'feature', '--conflict_resolution', 'ai', '--skip-picked-changes']);
  });
});

describe('Repo.refreshIdentity', () => {
  it('tracks the pause reason and clears it when sync resumes', async () => {
    const ws = { Paused: true, PauseReason: 'Workspace directory not found' as string | null };
    const r = repo({ async workspaces() { return { 'dv.ws.w': ws }; } });
    expect((await r.refreshIdentity()).pauseReason).toBe('Workspace directory not found');
    ws.Paused = false;
    ws.PauseReason = null;
    expect((await r.refreshIdentity()).pauseReason).toBeUndefined();
  });
});
