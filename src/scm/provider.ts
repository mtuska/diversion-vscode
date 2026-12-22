import * as vscode from 'vscode';
import * as path from 'node:path';
import type { Repo } from '../diversion/repo.js';
import type { FileChange, ChangeKind } from '../diversion/types.js';
import type { Logger } from '../util/log.js';
import { DiversionHistoryProvider } from './historyProvider.js';
import type { ChangeDecorationsProvider } from './changeDecorations.js';
import { isInsideOrEqual } from '../util/path.js';

const PROVIDER_ID = 'diversion';

/**
 * Upper bound on resource states rendered per group. Building a
 * `SourceControlResourceState` (with its per-item command + arguments) for
 * 100k+ changed files, and handing them all to the SCM view to render and
 * diff, freezes the extension host. We render the first N, keep the *true*
 * total in `sc.count` and the group label, and stop allocating past the cap.
 * (git's built-in SCM applies a similar guard.)
 */
const MAX_VISIBLE_RESOURCES = 5_000;

/**
 * SCM provider for one Diversion workspace. Owns a `vscode.SourceControl`,
 * its resource groups, and the refresh lifecycle.
 */
export class DiversionScmProvider implements vscode.Disposable {
  private readonly sc: vscode.SourceControl;
  private readonly groupStaged: vscode.SourceControlResourceGroup;
  private readonly groupChanges: vscode.SourceControlResourceGroup;
  private readonly groupConflicts: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[] = [];

  /**
   * Workspace-relative paths the user has explicitly "staged" for the next
   * commit. Diversion has no real staging area, so this is purely a UI
   * concept maintained per-workspace and persisted via `workspaceState`.
   * When commit fires with this set non-empty, we pass `dv commit <paths> -m`;
   * otherwise we use `dv commit -a -m`.
   */
  private readonly stagedPaths = new Set<string>();
  private readonly storageKey: string;
  private history: DiversionHistoryProvider | undefined;
  private _historyAvailable = false;

  /**
   * Absolute filesystem paths of workspace folders the user has open that
   * resolve to this repo. When non-empty AND none of them equals the repo
   * root, SCM display is filtered to changes inside one of these folders —
   * so opening `RepoRoot/Subdir/` shows only `Documentation/*`
   * changes even though the provider is rooted at `RepoRoot/`. Empty (or
   * containing the repo root) means "show all changes".
   */
  private openFolders: string[] = [];

  private refreshTimer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private pendingRefresh = false;
  /** Signature of the last rendered state; lets an identical refresh no-op. */
  private lastSignature: string | undefined;

  /** QuickDiff base-content provider, retained so we can invalidate its cache
   *  when HEAD moves (its base content is only stale after a commit/checkout). */
  private readonly quickDiff?: { invalidateAll?(): void };

  constructor(
    readonly repo: Repo,
    private readonly logger: Logger,
    private readonly storage: vscode.Memento,
    quickDiffProvider?: vscode.QuickDiffProvider & { invalidateAll?(): void },
    private readonly changeDecorations?: ChangeDecorationsProvider,
  ) {
    this.quickDiff = quickDiffProvider;
    this.storageKey = `diversion.staged.${repo.info.workspaceId}`;
    const persisted = this.storage.get<string[]>(this.storageKey, []);
    for (const p of persisted) this.stagedPaths.add(p);
    if (persisted.length > 0) {
      this.logger.info(`[scm] restored ${persisted.length} staged path(s) from workspaceState`);
    }

    this.sc = vscode.scm.createSourceControl(
      PROVIDER_ID,
      `Diversion · ${repo.info.repoName || path.basename(repo.root)}`,
      vscode.Uri.file(repo.root),
    );
    this.sc.inputBox.placeholder = 'Message (Ctrl+Enter to commit)';
    this.sc.acceptInputCommand = {
      command: 'diversion.commit',
      title: 'Commit',
      arguments: [this.sc],
    };

    if (quickDiffProvider) {
      this.sc.quickDiffProvider = quickDiffProvider;
    }

    // Native Source Control Graph integration. Requires the proposed API
    // `scmHistoryProvider` (declared in package.json's enabledApiProposals).
    // We try-catch in case the runtime hasn't enabled the proposal — the
    // graph view simply won't populate, but the rest of the provider still
    // works. See historyProvider.ts for opt-in details.
    try {
      const history = new DiversionHistoryProvider(this.repo, this.logger);
      // The `historyProvider` property is added by the proposed API; cast
      // through `any` so this still compiles when the proposal isn't loaded.
      (this.sc as { historyProvider?: DiversionHistoryProvider }).historyProvider = history;
      this.history = history;
      this._historyAvailable = true;
    } catch (err) {
      // Stable VS Code refuses proposed APIs to Marketplace extensions unless
      // the user opts in. Through 1.137 the declaration was stripped but this
      // assignment still went through, so the graph worked by accident; 1.138
      // enforces it here. extension.ts turns this into a one-time hint.
      this.logger.warn(`[scm] history provider unavailable: ${(err as Error).message}`);
    }

    // Order matches git's SCM convention: Conflicts → Staged → Changes
    // (the unstaged catch-all). What used to be "New" lives inside
    // Changes now, badged "A" via the FileDecorationProvider.
    this.groupConflicts = this.sc.createResourceGroup('conflicts', 'Conflicts');
    this.groupStaged = this.sc.createResourceGroup('staged', 'Staged Changes');
    this.groupChanges = this.sc.createResourceGroup('changes', 'Changes');
    this.groupConflicts.hideWhenEmpty = true;
    this.groupStaged.hideWhenEmpty = true;
    this.groupChanges.hideWhenEmpty = true;

    this.disposables.push(this.sc, this.groupConflicts, this.groupStaged, this.groupChanges);
  }

  get sourceControl(): vscode.SourceControl { return this.sc; }
  /** False when VS Code refused the proposed history API — no Source Control Graph. */
  get historyAvailable(): boolean { return this._historyAvailable; }
  get root(): string { return this.repo.root; }

  /**
   * Tell the provider which absolute folder paths the user has open that
   * map to this repo. The provider filters its visible change list to those
   * folders. Pass an empty array (or one that includes the repo root) to
   * disable filtering.
   */
  setOpenFolders(folders: readonly string[]): void {
    const next = [...folders];
    const a = this.openFolders.slice().sort();
    const b = next.slice().sort();
    if (a.length === b.length && a.every((v, i) => v === b[i])) return;
    this.openFolders = next;
    this.scheduleRefresh(0);
  }

  /** True when the configured filter would hide a path. */
  private isPathVisible(relPath: string): boolean {
    if (this.openFolders.length === 0) return true;
    // If any open folder IS the repo root, no filtering.
    if (this.openFolders.some((f) => f === this.repo.root)) return true;
    const abs = path.join(this.repo.root, relPath);
    for (const folder of this.openFolders) {
      if (isInsideOrEqual(folder, abs)) return true;
    }
    return false;
  }

  /** Schedule a refresh; coalesces rapid successive calls via debounce. */
  scheduleRefresh(debounceMs: number): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, debounceMs);
  }

  /** Run a refresh now. Coalesces concurrent calls (latest one waits for in-flight). */
  async refresh(): Promise<void> {
    if (this.inFlight) {
      this.pendingRefresh = true;
      return this.inFlight;
    }
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = undefined;
      if (this.pendingRefresh) {
        this.pendingRefresh = false;
        void this.refresh();
      }
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<void> {
    try {
      const before = {
        commitId: this.repo.info.commitId,
        branchName: this.repo.info.branchName,
      };

      const [state] = await Promise.all([
        this.repo.getState(),
        this.repo.refreshIdentity(),
      ]);

      // Drop any staged paths that no longer correspond to a change (e.g. the
      // user reverted the file or it was committed elsewhere). Persist if changed.
      const livePaths = new Set(state.changes.map((c) => c.path));
      let stagingChanged = false;
      for (const p of [...this.stagedPaths]) {
        if (!livePaths.has(p)) { this.stagedPaths.delete(p); stagingChanged = true; }
      }
      if (stagingChanged) this.persistStaged();

      // Bail out early if nothing that affects the rendered view changed —
      // during a sustained sync/build, `dv status` is re-run repeatedly and
      // often returns an identical result. Skipping the rebuild avoids
      // reallocating thousands of resource states and re-firing a
      // whole-repo decoration event for no visible change.
      const signature = this.computeSignature(state);
      if (signature === this.lastSignature) {
        this.logger.debug('[scm] refresh: state unchanged, skipping rebuild');
        return;
      }

      const staged: vscode.SourceControlResourceState[] = [];
      const changes: vscode.SourceControlResourceState[] = [];
      const decorationStates = new Map<string, ChangeKind>();

      let hidden = 0;
      let stagedTotal = 0;
      let changesTotal = 0;
      for (const change of state.changes) {
        // Decorations are populated for *every* changed file in the
        // repo, regardless of which workspace folders are open. The
        // open-folder filter only narrows the SCM panel listing —
        // applying it here too left the explorer un-decorated until
        // the user expanded down to each file.
        decorationStates.set(path.join(this.repo.root, change.path), change.kind);
        if (!this.isPathVisible(change.path)) { hidden++; continue; }
        const isStaged = this.stagedPaths.has(change.path);
        if (isStaged) {
          stagedTotal++;
          // Only build the (relatively expensive) resource state up to the
          // cap; totals above are still counted for the badge + label.
          if (staged.length < MAX_VISIBLE_RESOURCES) {
            staged.push(toResourceState(this.repo.root, change, true));
          }
        } else {
          changesTotal++;
          if (changes.length < MAX_VISIBLE_RESOURCES) {
            changes.push(toResourceState(this.repo.root, change, false));
          }
        }
      }

      const conflicts: vscode.SourceControlResourceState[] = [];
      for (const c of state.conflicts) {
        const rel = path.relative(this.repo.root, c.originalPath);
        if (!this.isPathVisible(rel)) { hidden++; continue; }
        conflicts.push({
          resourceUri: vscode.Uri.file(c.originalPath),
          decorations: { tooltip: `Sync conflict — local copy at ${c.sidecarPath}` },
          contextValue: 'conflict',
          command: {
            command: 'diversion.resolveConflict',
            title: 'Resolve',
            arguments: [vscode.Uri.file(c.originalPath), vscode.Uri.file(c.sidecarPath)],
          },
        });
      }

      this.groupConflicts.resourceStates = conflicts;
      this.groupStaged.resourceStates = staged;
      this.groupChanges.resourceStates = changes;
      this.groupStaged.label = labelWithCap('Staged Changes', stagedTotal, staged.length);
      this.groupChanges.label = labelWithCap('Changes', changesTotal, changes.length);
      this.sc.count = conflicts.length + stagedTotal + changesTotal;
      this.updateTitleButtons();
      this.updateActionButton(stagedTotal + changesTotal);
      this.history?.notifyCurrentChanged();
      // If the branch tip moved (commit, checkout, merge, etc.) tell
      // VS Code's graph view to re-query — `notifyCurrentChanged` only
      // updates the "current" indicator, not the commit list itself.
      const moved = this.repo.info.commitId !== before.commitId
        || this.repo.info.branchName !== before.branchName;
      if (moved) {
        const currentRef = this.history?.currentHistoryItemRef;
        this.history?.notifyRefsChanged(currentRef ? { modified: [currentRef] } : {});
        // Base (last-committed) content changed under every open editor —
        // re-fetch QuickDiff gutters (previously left stale until reopen).
        this.quickDiff?.invalidateAll?.();
      }
      this.changeDecorations?.setRepoState(this.repo.root, decorationStates);
      this.lastSignature = signature;
      const filterNote = this.openFolders.length > 0 && hidden > 0
        ? ` (${hidden} hidden by open-folder filter: ${this.openFolders.join(', ')})`
        : '';
      const capNote = changesTotal > changes.length || stagedTotal > staged.length
        ? ` (capped: showing ${changes.length}/${changesTotal} changes, ${staged.length}/${stagedTotal} staged)`
        : '';
      this.logger.debug(
        `[scm] refresh: ${conflicts.length} conflicts + ${stagedTotal} staged + ${changesTotal} changes${filterNote}${capNote}`,
      );
    } catch (err) {
      this.logger.error(`[scm] refresh failed for ${this.repo.root}`, err);
    }
  }

  /**
   * A cheap deterministic fingerprint of everything that affects the rendered
   * SCM view: the ordered change list, the conflict set, which paths are
   * staged, the open-folder filter, the current tip, and the sync flags shown
   * on the title pill. Two refreshes with the same signature render
   * identically, so the second can be skipped.
   *
   * Anything the render reads must appear here. `paused` / `readOnly` are in
   * the list because the early-out sits in front of `updateTitleButtons()` —
   * without them, pause/resume left a stale badge and tooltip on the branch
   * pill while the status bar (refreshed by a separate path) said otherwise.
   */
  private computeSignature(state: {
    changes: readonly FileChange[];
    conflicts: readonly { originalPath: string; sidecarPath: string }[];
  }): string {
    const parts: string[] = [
      `h:${this.repo.info.commitId}`,
      `b:${this.repo.info.branchName}`,
      `p:${this.repo.info.paused ? 1 : 0}`,
      `pr:${this.repo.info.pauseReason ?? ''}`,
      `r:${this.repo.info.readOnly ? 1 : 0}`,
      `f:${this.openFolders.join(',')}`,
      `s:${[...this.stagedPaths].sort().join(',')}`,
    ];
    for (const c of state.changes) {
      parts.push(`${c.kind}\t${c.path}\t${c.fromPath ?? ''}`);
    }
    // Include the sidecar, not just the original: numbered conflicts
    // (file.dv-conflict-2.txt) share an original path, so keying on the
    // original alone makes a second conflict on the same file invisible.
    for (const c of state.conflicts) parts.push(`x\t${c.originalPath}\t${c.sidecarPath}`);
    return parts.join('\n');
  }

  // ───── staging API ─────

  /** All currently-changed workspace-relative paths from the last refresh. */
  private allChangedPaths(): string[] {
    return this.getVisibleChangedPaths();
  }

  /**
   * Workspace-relative paths of every change the SCM panel is currently
   * displaying — i.e. after the open-folder filter has been applied.
   * Callers that want to operate on "what the user can actually see"
   * (commit, generate-commit-message, etc.) should use this instead of
   * the full repo diff so we don't act on changes outside their scope.
   */
  getVisibleChangedPaths(): string[] {
    const out = new Set<string>();
    for (const r of this.groupStaged.resourceStates) out.add(this.relPath(r.resourceUri));
    for (const r of this.groupChanges.resourceStates) out.add(this.relPath(r.resourceUri));
    return [...out];
  }

  /**
   * Live resource states from one of the SCM groups, used by
   * folder-row context-menu commands to expand a clicked folder into
   * the concrete files the underlying action needs (with their full
   * `contextValue`/`command` metadata intact).
   */
  getResourceStates(group: 'changes' | 'staged' | 'conflicts'): readonly vscode.SourceControlResourceState[] {
    switch (group) {
      case 'changes': return this.groupChanges.resourceStates;
      case 'staged': return this.groupStaged.resourceStates;
      case 'conflicts': return this.groupConflicts.resourceStates;
    }
  }

  /** Paths the user has staged for the next commit. */
  getStagedPaths(): string[] {
    return [...this.stagedPaths];
  }

  stage(paths: readonly string[]): void {
    let added = false;
    for (const p of paths) if (!this.stagedPaths.has(p)) { this.stagedPaths.add(p); added = true; }
    if (added) { this.persistStaged(); this.scheduleRefresh(0); }
  }

  unstage(paths: readonly string[]): void {
    let removed = false;
    for (const p of paths) if (this.stagedPaths.delete(p)) removed = true;
    if (removed) { this.persistStaged(); this.scheduleRefresh(0); }
  }

  stageAll(): void {
    let added = false;
    for (const p of this.allChangedPaths()) if (!this.stagedPaths.has(p)) { this.stagedPaths.add(p); added = true; }
    if (added) { this.persistStaged(); this.scheduleRefresh(0); }
  }

  unstageAll(): void {
    if (this.stagedPaths.size === 0) return;
    this.stagedPaths.clear();
    this.persistStaged();
    this.scheduleRefresh(0);
  }

  /** Clear staging state — call after a successful commit. */
  clearStaged(): void {
    this.stagedPaths.clear();
    this.persistStaged();
  }

  /**
   * Force the Source Control Graph to re-query refs and history. Used by
   * the commit command — we *know* the branch tip moved, and the inline
   * before/after check in `doRefresh()` can race with `refreshIdentity()`
   * polling done before refresh, so we explicitly fire the event here
   * rather than rely on the comparison detecting movement.
   */
  notifyHistoryRefsChanged(): void {
    if (!this.history) return;
    this.history.notifyCurrentChanged();
    const currentRef = this.history.currentHistoryItemRef;
    this.history.notifyRefsChanged(currentRef ? { modified: [currentRef] } : {});
  }

  private persistStaged(): void {
    void this.storage.update(this.storageKey, [...this.stagedPaths]);
  }

  private relPath(uri: vscode.Uri): string {
    return path.relative(this.repo.root, uri.fsPath);
  }

  /**
   * Populate the SCM panel header buttons that sit on the repo row next to
   * the title. Both buttons are visible at all times — the branch pill and
   * an ellipsis that opens the full action quick-pick.
   *
   * `statusBarCommands` is the only API surface for visible buttons here;
   * `scm/sourceControl` menu contributions render only on right-click.
   */
  private updateTitleButtons(): void {
    const id = this.repo.info;
    const branch = id.branchName || '?';
    const paused = id.paused ? ' $(debug-pause)' : '';
    const ro = id.readOnly ? ' $(lock)' : '';
    this.sc.statusBarCommands = [
      {
        command: 'diversion.switchBranch',
        title: `$(git-branch) ${branch}${paused}${ro}`,
        tooltip: [
          `Repo: ${id.repoName}`,
          `Branch: ${branch} (${id.branchId})`,
          `Commit: ${id.commitId}`,
          id.paused ? `Sync: paused${id.pauseReason ? ` — ${id.pauseReason}` : ''}` : 'Sync: active',
          'Click to switch branch',
        ].join('\n'),
      },
      {
        command: 'diversion.moreActions',
        title: '$(ellipsis)',
        tooltip: 'Diversion: more actions',
      },
    ];
  }

  /**
   * Big primary "Commit" button below the SCM input box (the same surface
   * Git uses for its blue commit button). Renders only when the
   * `scmActionButton` proposed API is enabled; otherwise the assignment is
   * a no-op and users still get the navigation-bar commit button.
   *
   * `secondaryCommands` is the dropdown — VS Code renders a chevron next to
   * the main button. We group them so each section is separated by a thin
   * line: commit variants in one group, branch action in another.
   */
  private updateActionButton(changeCount: number): void {
    const stagedCount = this.stagedPaths.size;
    const buttonLabel = stagedCount > 0
      ? `$(check) Commit Staged (${stagedCount})`
      : '$(check) Commit All' + (changeCount > 0 ? ` (${changeCount})` : '');
    const actionButton: vscode.SourceControlActionButton = {
      command: {
        command: 'diversion.commit',
        title: buttonLabel,
        shortTitle: 'Commit',
        tooltip: stagedCount > 0
          ? `Commit ${stagedCount} staged change(s)`
          : 'Commit all changes',
        arguments: [this.sc],
      },
      secondaryCommands: [
        [
          {
            command: 'diversion.commit',
            title: 'Commit',
            arguments: [this.sc],
          },
          {
            command: 'diversion.commitToNewBranch',
            title: 'Commit to New Branch…',
            tooltip: 'Create and switch to a new branch, then commit',
            arguments: [this.sc],
          },
        ],
      ],
      enabled: changeCount > 0,
    };
    try {
      this.sc.actionButton = actionButton;
    } catch (err) {
      // The proposed API isn't enabled at runtime — fall back to the
      // navigation-bar commit button and chevron.
      this.logger.debug(`[scm] actionButton unavailable: ${(err as Error).message}`);
    }
  }

  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const d of this.disposables) d.dispose();
  }
}

/**
 * Group label that honestly reflects a capped render: `Changes` normally,
 * `Changes (5000 of 128340)` when the rendered list was truncated.
 */
function labelWithCap(base: string, total: number, shown: number): string {
  return total > shown ? `${base} (${shown} of ${total})` : base;
}

function toResourceState(
  root: string,
  change: FileChange,
  isStaged: boolean,
): vscode.SourceControlResourceState {
  const uri = vscode.Uri.file(path.join(root, change.path));
  // contextValue drives the inline / context-menu when-clauses in package.json
  // and is also read by the discard command to choose between fs.rm (added)
  // and `dv reset -f` (modified/deleted/renamed). Encoding the kind on the
  // unstaged side keeps that branching declarative.
  const contextValue = isStaged ? `staged-${change.kind}` : `unstaged-${change.kind}`;
  return {
    resourceUri: uri,
    decorations: decorationsFor(change.kind),
    contextValue,
    command: {
      command: 'diversion.openResource',
      title: 'Open',
      arguments: [uri, change.kind],
    },
  };
}

function decorationsFor(kind: ChangeKind): vscode.SourceControlResourceDecorations {
  switch (kind) {
    case 'added':
      return { tooltip: 'Added', light: { iconPath: undefined }, dark: { iconPath: undefined } };
    case 'modified':
      return { tooltip: 'Modified' };
    case 'deleted':
      return { tooltip: 'Deleted', strikeThrough: true, faded: true };
    case 'renamed':
      return { tooltip: 'Renamed' };
  }
}

