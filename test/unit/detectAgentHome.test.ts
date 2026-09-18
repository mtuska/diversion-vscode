import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findDiversionRoot } from '../../src/diversion/detect';

const made: string[] = [];
function tree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-detect-'));
  made.push(root);
  return root;
}
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('findDiversionRoot', () => {
  it('finds a repo marker walking up', async () => {
    const home = tree();
    const repo = path.join(home, 'Diversion', 'Proj');
    fs.mkdirSync(path.join(repo, '.diversion'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'Source', 'Deep'), { recursive: true });
    expect(await findDiversionRoot(path.join(repo, 'Source', 'Deep'), path.join(home, '.diversion')))
      .toBe(repo);
  });

  // The agent keeps config, logs, and credentials in ~/.diversion. Opening
  // any unrelated folder under the home directory used to "find" a repo at ~.
  it("does not mistake the agent's own home directory for a repo", async () => {
    const home = tree();
    fs.mkdirSync(path.join(home, '.diversion'));
    fs.mkdirSync(path.join(home, 'Workspace', 'Engine'), { recursive: true });
    expect(await findDiversionRoot(path.join(home, 'Workspace', 'Engine'), path.join(home, '.diversion')))
      .toBeUndefined();
  });

  it('still finds a real repo nested under the home directory', async () => {
    const home = tree();
    fs.mkdirSync(path.join(home, '.diversion'));
    const repo = path.join(home, 'Diversion', 'Proj');
    fs.mkdirSync(path.join(repo, '.diversion'), { recursive: true });
    expect(await findDiversionRoot(repo, path.join(home, '.diversion'))).toBe(repo);
  });

  // /home → /var/home on Fedora Atomic: reach the agent home through a symlink.
  it('recognizes the agent home through a symlinked path', async () => {
    const real = tree();
    fs.mkdirSync(path.join(real, '.diversion'));
    fs.mkdirSync(path.join(real, 'Workspace'));
    const link = path.join(tree(), 'home-link');
    fs.symlinkSync(real, link);
    expect(await findDiversionRoot(path.join(link, 'Workspace'), path.join(real, '.diversion')))
      .toBeUndefined();
  });
});
