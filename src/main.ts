import { App, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, TAbstractFile, addIcon, requestUrl } from "obsidian";
import type { SyncRequest, SyncFile, SyncResponse, PullFile, RenameRecord } from "./types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface TideSettings {
  apiKey: string;
  siteId: string;
  deviceId: string;
  deviceLabel: string;
  autoSync: boolean;
  syncIntervalMinutes: number;
  includeFolders: string; // comma-separated; empty = sync everything
  excludeFolders: string; // comma-separated
}

interface SyncState {
  cursor: string | null;
  lastSyncAt: string | null;
  lastPushed: number;
  lastPulled: number;
  lastErrors: number;
}

interface StatusInfo {
  site: { id: string; name: string; slug: string };
  user: { email: string; plan: string };
}

interface ConflictBlock {
  mine: string;
  theirs: string;
  raw: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_URL = "https://sidian.app";

const TIDE_ICON_INNER = `
  <rect width="32" height="32" rx="7" fill="#09090b"/>
  <polygon points="11,6 21,6 25,13 7,13" fill="#a78bfa"/>
  <polygon points="7,13 11,6 16,13" fill="#8b5cf6"/>
  <polygon points="21,6 25,13 16,13" fill="#c4b5fd" opacity="0.8"/>
  <polygon points="7,13 16,13 16,28" fill="#6d28d9"/>
  <polygon points="16,13 25,13 16,28" fill="#7c3aed"/>
  <line x1="7" y1="13" x2="25" y2="13" stroke="#09090b" stroke-width="0.8"/>
  <line x1="16" y1="13" x2="16" y2="28" stroke="#09090b" stroke-width="0.5" opacity="0.4"/>
`;

// addIcon uses viewBox="0 0 100 100"; scale our 32×32 art to fill it
const TIDE_ICON = `<g transform="scale(3.125)">${TIDE_ICON_INNER}</g>`;

const DEFAULT_SETTINGS: TideSettings = {
  apiKey: "",
  siteId: "",
  deviceId: "",
  deviceLabel: "",
  autoSync: true,
  syncIntervalMinutes: 5,
  includeFolders: "",
  excludeFolders: "",
};

const BINARY_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  zip: "application/zip",
};

const DEBOUNCE_MS = 2000;

function getPlatformName(): string {
  return Platform.isMobile
    ? Platform.isIosApp ? "iOS" : "Android"
    : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : "Desktop";
}

function tideNotice(
  message: string,
  color: "green" | "purple" | "red" | null,
  duration = 6000,
): Notice {
  const n = new Notice(message, duration);
  if (color) n.messageEl.addClass(`tide-notice-${color}`);
  return n;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default class TidePlugin extends Plugin {
  settings: TideSettings = DEFAULT_SETTINGS;

  pendingPush = new Set<string>();
  private pendingDeletions = new Set<string>();
  private pendingRenames = new Map<string, string>(); // from → to
  private debounceTimers = new Map<string, number>();
  private suppressedPaths = new Set<string>(); // paths we just wrote — ignore their modify events
  private isSyncing = false;
  private statusBarEl: HTMLElement | null = null;

  async onload() {
    addIcon("tide", TIDE_ICON);
    await this.loadSettings();

    // Generate device ID on first install
    if (!this.settings.deviceId) {
      this.settings.deviceId = crypto.randomUUID();
      this.settings.deviceLabel = `Obsidian (${getPlatformName()})`;
      await this.saveSettings();
    }

    // Status bar — shows pending count; click to open publish modal
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("tide-status-bar");
    this.statusBarEl.addEventListener("click", () => {
      new PublishModal(this.app, this).open();
    });
    this.updateStatusBar();

    // Ribbon — opens publish modal
    this.addRibbonIcon("tide", "Publish with Tide", () => {
      new PublishModal(this.app, this).open();
    });

    // Commands
    this.addCommand({
      id: "open-publish-modal",
      name: "Publish changes…",
      callback: () => { new PublishModal(this.app, this).open(); },
    });

    this.addCommand({
      id: "sync-vault",
      name: "Sync vault",
      callback: () => { void this.runSync({ manual: true }); },
    });

    this.addCommand({
      id: "sync-full",
      name: "Full sync (reset cursor)",
      callback: () => { void this.runSync({ fullPush: true, manual: true }); },
    });

    this.addCommand({
      id: "sync-active-file",
      name: "Sync active file",
      callback: () => { void this.syncActiveFile(); },
    });

    this.addCommand({
      id: "resolve-conflicts",
      name: "Resolve conflicts in current file",
      callback: () => { void this.resolveConflictsInActiveFile(); },
    });

    this.addCommand({
      id: "find-conflicts",
      name: "Find all files with conflicts",
      callback: () => { void this.findAndResolveConflicts(); },
    });

    this.addSettingTab(new TideSettingTab(this.app, this));

    // Vault event listeners — track changes, don't auto-push
    this.registerEvent(
      this.app.vault.on("modify", (file) => { void this.onFileChange(file); })
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => { void this.onFileChange(file); })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => { void this.onFileDelete(file); })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => { void this.onFileRename(file, oldPath); })
    );

    // Background sync interval (push pending + pull from other devices)
    if (this.settings.autoSync) {
      this.registerInterval(
        window.setInterval(() => { void this.runSync(); }, this.settings.syncIntervalMinutes * 60 * 1000)
      );
    }

    // Startup sync (pull-only if nothing pending)
    void this.runSync();
  }

  // ---------------------------------------------------------------------------
  // Status bar
  // ---------------------------------------------------------------------------

  updateStatusBar() {
    if (!this.statusBarEl) return;
    const n = this.pendingPush.size;
    if (n === 0) {
      this.statusBarEl.setText("✓");
      this.statusBarEl.setAttribute("aria-label", "Tide: up to date — click to publish");
    } else {
      this.statusBarEl.setText(`↑ ${n}`);
      this.statusBarEl.setAttribute("aria-label", `Tide: ${n} file${n !== 1 ? "s" : ""} pending — click to publish`);
    }
  }

  // ---------------------------------------------------------------------------
  // Vault events — track changes without auto-pushing
  // ---------------------------------------------------------------------------

  private async onFileChange(file: TAbstractFile) {
    if (!(file instanceof TFile)) return;
    if (this.suppressedPaths.has(file.path)) return;
    if (!this.shouldSync(file.path)) return;

    const existing = this.debounceTimers.get(file.path);
    if (existing) window.clearTimeout(existing);

    const timer: number = window.setTimeout(() => {
      this.debounceTimers.delete(file.path);
      this.pendingPush.add(file.path);
      this.updateStatusBar();
    }, DEBOUNCE_MS);

    this.debounceTimers.set(file.path, timer);
  }

  private async onFileDelete(file: TAbstractFile) {
    if (!(file instanceof TFile)) return;
    if (!this.shouldSync(file.path)) return;
    this.pendingPush.delete(file.path);
    this.pendingDeletions.add(file.path);
    this.updateStatusBar();
  }

  private async onFileRename(file: TAbstractFile, oldPath: string) {
    if (!(file instanceof TFile)) return;
    const newPath = file.path;
    const fromSynced = this.shouldSync(oldPath);
    const toSynced = this.shouldSync(newPath);

    if (fromSynced && toSynced) {
      let origin = oldPath;
      for (const [from, to] of this.pendingRenames) {
        if (to === oldPath) { origin = from; this.pendingRenames.delete(from); break; }
      }
      this.pendingRenames.set(origin, newPath);
      this.pendingPush.delete(oldPath);
      this.pendingDeletions.delete(oldPath);
    } else if (fromSynced) {
      this.pendingDeletions.add(oldPath);
      this.pendingRenames.delete(oldPath);
    } else if (toSynced) {
      this.pendingPush.add(newPath);
    }
    this.updateStatusBar();
  }

  // ---------------------------------------------------------------------------
  // Sync cycle
  // ---------------------------------------------------------------------------

  async runSync(opts: { fullPush?: boolean; manual?: boolean; forcePaths?: Set<string> } = {}) {
    if (!this.validateSettings()) return;
    if (this.isSyncing) return;

    this.isSyncing = true;

    try {
      const state = await this.getSyncState();
      const isFirstSync = !state.cursor || opts.fullPush;

      // Snapshot queues — if forcePaths given (modal-triggered), only push those
      let pushPaths: Set<string>;
      if (opts.forcePaths) {
        pushPaths = opts.forcePaths;
        opts.forcePaths.forEach(p => this.pendingPush.delete(p));
      } else {
        pushPaths = new Set(this.pendingPush);
        this.pendingPush.clear();
      }

      const deletionPaths = new Set(this.pendingDeletions);
      const renamePairs = new Map(this.pendingRenames);
      this.pendingDeletions.clear();
      this.pendingRenames.clear();

      // Collect files to push
      let filesToPush: TFile[];
      if (isFirstSync && !opts.forcePaths) {
        filesToPush = this.app.vault.getFiles().filter((f) => this.shouldSync(f.path));
      } else {
        filesToPush = Array.from(pushPaths)
          .map((p) => this.app.vault.getAbstractFileByPath(p))
          .filter((f): f is TFile => f instanceof TFile);
      }

      const pushFiles: SyncFile[] = (
        await Promise.all(filesToPush.map((f) => this.buildPushFile(f)))
      ).filter((f): f is SyncFile => f !== null);

      if (pushFiles.length === 0 && deletionPaths.size === 0 && renamePairs.size === 0 && !isFirstSync) {
        if (opts.manual) tideNotice("Tide: nothing to sync", null, 6000);
        return;
      }

      const renames: RenameRecord[] = isFirstSync && !opts.forcePaths
        ? []
        : Array.from(renamePairs.entries()).map(([from, to]) => ({ from, to }));

      const body: SyncRequest = {
        siteId: this.settings.siteId,
        files: pushFiles,
        deletedPaths: Array.from(deletionPaths),
        renames,
        deviceId: this.settings.deviceId,
        deviceLabel: this.settings.deviceLabel || `Obsidian (${getPlatformName()})`,
        cursor: isFirstSync && !opts.forcePaths ? null : state.cursor,
      };

      const res = await requestUrl({
        url: `${API_URL}/api/v1/sync`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.settings.apiKey}`,
        },
        body: JSON.stringify(body),
        throw: false,
      });

      if (res.status === 402) {
        const err = res.json as Record<string, string> ?? {};
        tideNotice(`Tide: plan limit reached — ${err.error ?? "upgrade your plan"}`, "red");
        return;
      }

      const isOk = res.status >= 200 && res.status < 300;
      if (!isOk) {
        const err = res.json as Record<string, string> ?? {};
        tideNotice(`Tide: sync failed (${res.status}) — ${err.error ?? "unknown error"}`, "red");
        console.error("[Tide] server error", res.status, err);
        pushPaths.forEach((p) => this.pendingPush.add(p));
        deletionPaths.forEach((p) => this.pendingDeletions.add(p));
        renamePairs.forEach((to, from) => this.pendingRenames.set(from, to));
        return;
      }

      const data: SyncResponse = res.json as SyncResponse;

      // Handle conflicts
      const conflictPaths = new Set<string>();
      const conflictFiles: TFile[] = [];
      for (const conflict of data.conflicts ?? []) {
        const localFile = this.app.vault.getAbstractFileByPath(conflict.path);
        if (!(localFile instanceof TFile)) continue;
        try {
          if (isBinaryExtension(localFile.extension)) {
            const localContent = arrayBufferToBase64(await this.app.vault.readBinary(localFile));
            const cpPath = conflictCopyPath(conflict.path, conflict.serverClientUpdatedAt);
            await this.ensureParentFolder(cpPath);
            await this.app.vault.createBinary(cpPath, base64ToArrayBuffer(localContent));
            tideNotice(`Tide: binary conflict on "${conflict.path}" — your version saved as conflict copy`, "red");
          } else {
            const localContent = await this.app.vault.read(localFile);
            const serverPulled = data.pull?.find((p) => p.path === conflict.path);
            const serverContent = serverPulled?.content ?? "";
            const markers = `<<<<<<< Your changes\n${localContent}\n=======\n${serverContent}\n>>>>>>> Server`;
            this.suppressedPaths.add(conflict.path);
            window.setTimeout(() => this.suppressedPaths.delete(conflict.path), DEBOUNCE_MS + 500);
            await this.app.vault.modify(localFile, markers);
            conflictPaths.add(conflict.path);
            conflictFiles.push(localFile);
          }
        } catch (e) {
          console.error("[Tide] failed to handle conflict for", conflict.path, e);
        }
      }

      if (conflictFiles.length > 0) {
        const n = conflictFiles.length;
        const notice = tideNotice(
          `Tide: ${n} conflict${n !== 1 ? "s" : ""} — click to resolve`,
          "red",
          0,
        );
        notice.messageEl.addClass("tide-notice-clickable");
        notice.messageEl.addEventListener("click", () => {
          notice.hide();
          new ConflictModal(this.app, this, conflictFiles[0]).open();
        });
      }

      // Write pulled files
      for (const pulled of data.pull ?? []) {
        if (conflictPaths.has(pulled.path)) continue;
        if (!this.shouldSync(pulled.path)) continue;
        try {
          await this.writePulledFile(pulled);
        } catch (e) {
          console.error("[Tide] failed to write pulled file", pulled.path, e);
        }
      }

      // Apply remote deletions
      for (const deletedPath of data.deletions ?? []) {
        if (pushPaths.has(deletedPath)) continue;
        const localFile = this.app.vault.getAbstractFileByPath(deletedPath);
        if (localFile instanceof TFile) {
          try {
            await this.app.fileManager.trashFile(localFile);
          } catch (e) {
            console.error("[Tide] failed to delete", deletedPath, e);
          }
        }
      }

      if (data.newCursor) {
        await this.saveSyncState({
          cursor: data.newCursor,
          lastSyncAt: new Date().toISOString(),
          lastPushed: data.processed ?? 0,
          lastPulled: data.pull?.length ?? 0,
          lastErrors: data.errors?.length ?? 0,
        });
      }

      if (data.errors && data.errors.length > 0) {
        tideNotice(`Tide: synced with ${data.errors.length} error(s). Check console.`, "red", 8000);
        console.error("[Tide] sync errors", data.errors);
      } else {
        const pulled = data.pull?.length ?? 0;
        const pushed = data.processed ?? 0;
        if (pushed > 0) tideNotice(`Tide: ↑ ${pushed}`, "green", 8000);
        if (pulled > 0) tideNotice(`Tide: ↓ ${pulled}`, "purple", 8000);
        if (pushed === 0 && pulled === 0 && opts.manual) {
          tideNotice("Tide: nothing to sync", null, 6000);
        }
      }
    } catch (e) {
      tideNotice("Tide: sync failed. Check console.", "red");
      console.error("[Tide]", e);
    } finally {
      this.isSyncing = false;
      this.updateStatusBar();
    }
  }

  async syncActiveFile() {
    if (!this.validateSettings()) return;
    const active = this.app.workspace.getActiveFile();
    if (!active) { new Notice("Tide: no active file.", 6000); return; }
    this.pendingPush.add(active.path);
    await this.runSync({ manual: true });
  }

  async resolveConflictsInActiveFile() {
    const active = this.app.workspace.getActiveFile();
    if (!active) { new Notice("Tide: no active file."); return; }
    if (active.extension !== "md") { new Notice("Tide: only markdown files can have conflicts."); return; }
    const content = await this.app.vault.read(active);
    const blocks = parseConflicts(content);
    if (blocks.length === 0) { new Notice("Tide: no conflicts found in this file."); return; }
    new ConflictModal(this.app, this, active).open();
  }

  async findAndResolveConflicts() {
    const files = this.app.vault.getMarkdownFiles();
    const results: TFile[] = [];
    for (const f of files) {
      const c = await this.app.vault.read(f);
      if (c.includes("<<<<<<< Your changes")) results.push(f);
    }
    if (results.length === 0) { new Notice("Tide: no conflict files found."); return; }
    new Notice(`Tide: found ${results.length} file${results.length !== 1 ? "s" : ""} with conflicts`);
    new ConflictModal(this.app, this, results[0]).open();
  }

  // ---------------------------------------------------------------------------
  // File helpers
  // ---------------------------------------------------------------------------

  private async buildPushFile(file: TFile): Promise<SyncFile | null> {
    try {
      const binary = isBinaryExtension(file.extension);
      const clientUpdatedAt = new Date(file.stat.mtime).toISOString();

      if (binary) {
        const buffer = await this.app.vault.readBinary(file);
        const content = arrayBufferToBase64(buffer);
        const checksum = await sha256Binary(buffer);
        return {
          path: file.path,
          content,
          checksum,
          clientUpdatedAt,
          isBinary: true,
          mimeType: BINARY_MIME[file.extension.toLowerCase()] ?? "application/octet-stream",
        };
      } else {
        const content = await this.app.vault.read(file);
        const checksum = await sha256(content);
        return { path: file.path, content, checksum, clientUpdatedAt, isBinary: false };
      }
    } catch (e) {
      console.error("[Tide] failed to read file", file.path, e);
      return null;
    }
  }

  private async writePulledFile(pulled: PullFile) {
    this.suppressedPaths.add(pulled.path);
    window.setTimeout(() => this.suppressedPaths.delete(pulled.path), DEBOUNCE_MS + 500);

    await this.ensureParentFolder(pulled.path);
    const existing = this.app.vault.getAbstractFileByPath(pulled.path);

    if (pulled.isBinary) {
      const buffer = base64ToArrayBuffer(pulled.content);
      if (existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, buffer);
      } else {
        await this.app.vault.createBinary(pulled.path, buffer);
      }
    } else {
      if (existing instanceof TFile) {
        await this.app.vault.process(existing, () => pulled.content);
      } else {
        await this.app.vault.create(pulled.path, pulled.content);
      }
    }
  }

  private async ensureParentFolder(filePath: string) {
    const parts = filePath.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current).catch(() => {});
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Selective sync
  // ---------------------------------------------------------------------------

  private shouldSync(path: string): boolean {
    const includes = this.getIncludeFolders();
    const excludes = this.getExcludeFolders();

    if (excludes.some((f) => path === f || path.startsWith(f + "/"))) return false;
    if (includes.length > 0) {
      return includes.some((f) => path === f || path.startsWith(f + "/"));
    }
    return true;
  }

  getIncludeFolders(): string[] {
    return this.settings.includeFolders
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  getExcludeFolders(): string[] {
    return this.settings.excludeFolders
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // ---------------------------------------------------------------------------
  // Settings & sync state
  // ---------------------------------------------------------------------------

  async loadSettings() {
    const raw = ((await this.loadData()) ?? {}) as Record<string, unknown>;
    const { __syncStates: _unused, ...settingsRaw } = raw;
    void _unused;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, settingsRaw) as TideSettings;
  }

  async saveSettings() {
    const raw = ((await this.loadData()) ?? {}) as Record<string, unknown>;
    const syncStates: unknown = raw.__syncStates ?? {};
    await this.saveData({ ...this.settings, __syncStates: syncStates });
  }

  async getSyncState(): Promise<SyncState> {
    const raw = (await this.loadData()) as Record<string, unknown> | null;
    const states = ((raw ?? {}).__syncStates ?? {}) as Record<string, SyncState>;
    const s = states[this.settings.siteId];
    return s ?? { cursor: null, lastSyncAt: null, lastPushed: 0, lastPulled: 0, lastErrors: 0 };
  }

  async saveSyncState(state: SyncState) {
    const raw = ((await this.loadData()) ?? {}) as Record<string, unknown>;
    const states = ((raw.__syncStates ?? {}) as Record<string, SyncState>);
    await this.saveData({ ...raw, __syncStates: { ...states, [this.settings.siteId]: state } });
  }

  async fetchStatus(): Promise<StatusInfo | null> {
    const { apiKey, siteId } = this.settings;
    if (!apiKey || !siteId) return null;
    try {
      const res = await requestUrl({
        url: `${API_URL}/api/v1/status?siteId=${encodeURIComponent(siteId)}`,
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        throw: false,
      });
      if (res.status < 200 || res.status >= 300) return null;
      return res.json as StatusInfo;
    } catch {
      return null;
    }
  }

  private validateSettings(): boolean {
    if (!this.settings.apiKey || !this.settings.siteId) {
      new Notice("Tide: configure your API key and Site ID in settings.");
      return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Publish modal
// ---------------------------------------------------------------------------

class PublishModal extends Modal {
  private plugin: TidePlugin;
  private siteName = "";
  private pendingFiles: TFile[] = [];
  private selected = new Set<string>();
  private filterQuery = "";

  constructor(app: App, plugin: TidePlugin) {
    super(app);
    this.plugin = plugin;
    this.modalEl.addClass("tide-publish-modal");
    this.setTitle("Publish changes");
  }

  async onOpen() {
    const { contentEl } = this;
    contentEl.createEl("p", { text: "Loading…", cls: "tide-publish-loading" });

    const info = await this.plugin.fetchStatus();
    this.siteName = info?.site.name ?? "your site";

    this.pendingFiles = Array.from(this.plugin.pendingPush)
      .map(p => this.app.vault.getAbstractFileByPath(p))
      .filter((f): f is TFile => f instanceof TFile)
      .sort((a, b) => a.path.localeCompare(b.path));

    this.selected = new Set(this.pendingFiles.map(f => f.path));

    contentEl.empty();
    this.render();
  }

  onClose() {
    this.contentEl.empty();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    // Header: "Publishing to [site-name]" + filter input
    const headerRow = contentEl.createDiv({ cls: "tide-publish-header-row" });
    const siteInfo = headerRow.createDiv({ cls: "tide-publish-site-info" });
    siteInfo.createSpan({ text: "Publishing to ", cls: "tide-publish-to-label" });
    siteInfo.createSpan({ text: this.siteName, cls: "tide-publish-site-name" });

    const filterInput = headerRow.createEl("input", {
      attr: { type: "text", placeholder: "Filter…" },
      cls: "tide-publish-filter",
    });
    filterInput.value = this.filterQuery;
    filterInput.addEventListener("input", () => {
      this.filterQuery = filterInput.value;
      renderList();
      updateCount();
    });

    // Section heading + select controls
    const sectionHeader = contentEl.createDiv({ cls: "tide-publish-section-header" });
    sectionHeader.createDiv({ text: "Changed", cls: "tide-publish-section-title" });

    const sectionActions = sectionHeader.createDiv({ cls: "tide-publish-section-actions" });
    const selectedCountEl = sectionActions.createSpan({ cls: "tide-publish-selected-count" });

    const updateCount = () => {
      const visible = this.filteredFiles();
      const sel = visible.filter(f => this.selected.has(f.path)).length;
      selectedCountEl.setText(`${sel}/${visible.length} selected`);
    };
    updateCount();

    const selectAllBtn = sectionActions.createEl("button", { text: "Select all", cls: "tide-publish-link-btn" });
    selectAllBtn.addEventListener("click", () => {
      this.filteredFiles().forEach(f => this.selected.add(f.path));
      updateCount();
      updatePublishBtn();
      renderList();
    });

    const deselectAllBtn = sectionActions.createEl("button", { text: "Deselect all", cls: "tide-publish-link-btn" });
    deselectAllBtn.addEventListener("click", () => {
      this.filteredFiles().forEach(f => this.selected.delete(f.path));
      updateCount();
      updatePublishBtn();
      renderList();
    });

    // File list
    const listEl = contentEl.createDiv({ cls: "tide-publish-list" });

    const renderList = () => {
      listEl.empty();
      const files = this.filteredFiles();

      if (files.length === 0) {
        const msg = this.pendingFiles.length === 0
          ? "Nothing to publish — all files are up to date."
          : "No files match your filter.";
        listEl.createDiv({ text: msg, cls: "tide-publish-empty" });
        return;
      }

      for (const file of files) {
        const row = listEl.createDiv({ cls: "tide-publish-row" });

        const cb = row.createEl("input", { attr: { type: "checkbox" }, cls: "tide-publish-checkbox" }) as HTMLInputElement;
        cb.checked = this.selected.has(file.path);
        cb.addEventListener("change", () => {
          if (cb.checked) this.selected.add(file.path);
          else this.selected.delete(file.path);
          updateCount();
          updatePublishBtn();
        });

        const pathEl = row.createDiv({ cls: "tide-publish-path" });
        const folderPath = file.parent?.path ?? "";
        if (folderPath && folderPath !== "/") {
          pathEl.createSpan({ text: folderPath + "/", cls: "tide-publish-folder" });
        }
        pathEl.createSpan({ text: file.name, cls: "tide-publish-filename" });

        row.addEventListener("click", (e) => {
          if (e.target === cb) return;
          cb.checked = !cb.checked;
          cb.dispatchEvent(new Event("change"));
        });
      }
    };

    renderList();

    // Footer
    const footer = contentEl.createDiv({ cls: "tide-publish-footer" });

    const cancelBtn = footer.createEl("button", { text: "Cancel", cls: "tide-publish-cancel-btn" });
    cancelBtn.addEventListener("click", () => this.close());

    const publishBtn = footer.createEl("button", { cls: "tide-publish-publish-btn" }) as HTMLButtonElement;

    const updatePublishBtn = () => {
      const n = this.selected.size;
      publishBtn.textContent = `Publish${n > 0 ? ` (${n})` : ""}`;
      publishBtn.disabled = n === 0;
    };
    updatePublishBtn();

    publishBtn.addEventListener("click", async () => {
      if (this.selected.size === 0) return;
      publishBtn.textContent = "Publishing…";
      publishBtn.disabled = true;
      const toSync = new Set(this.selected);
      this.close();
      await this.plugin.runSync({ manual: true, forcePaths: toSync });
    });
  }

  private filteredFiles(): TFile[] {
    if (!this.filterQuery) return this.pendingFiles;
    const q = this.filterQuery.toLowerCase();
    return this.pendingFiles.filter(f => f.path.toLowerCase().includes(q));
  }
}

// ---------------------------------------------------------------------------
// Conflict resolution
// ---------------------------------------------------------------------------

interface DiffLine {
  type: "same" | "mine" | "theirs";
  text: string;
}

interface HunkItem {
  type: "line" | "separator";
  line?: DiffLine;
  skipped?: number;
}

function diffLines(a: string, b: string): DiffLine[] {
  const aLines = a.split("\n").slice(0, 400);
  const bLines = b.split("\n").slice(0, 400);
  const m = aLines.length, n = bLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = aLines[i] === bLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (aLines[i] === bLines[j]) {
      result.push({ type: "same", text: aLines[i] }); i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: "mine", text: aLines[i++] });
    } else {
      result.push({ type: "theirs", text: bLines[j++] });
    }
  }
  while (i < m) result.push({ type: "mine", text: aLines[i++] });
  while (j < n) result.push({ type: "theirs", text: bLines[j++] });
  return result;
}

function buildHunks(diff: DiffLine[], context = 3): HunkItem[] {
  const changed = new Set<number>();
  diff.forEach((l, i) => { if (l.type !== "same") changed.add(i); });
  if (changed.size === 0) return [];
  const visible = new Set<number>();
  changed.forEach(i => {
    for (let k = Math.max(0, i - context); k <= Math.min(diff.length - 1, i + context); k++) {
      visible.add(k);
    }
  });
  const result: HunkItem[] = [];
  let prev = -1;
  Array.from(visible).sort((a, b) => a - b).forEach(i => {
    if (prev !== -1 && i > prev + 1) result.push({ type: "separator", skipped: i - prev - 1 });
    result.push({ type: "line", line: diff[i] });
    prev = i;
  });
  return result;
}

function parseConflicts(content: string): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  const regex = /<<<<<<< Your changes\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> Server/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    blocks.push({ mine: match[1], theirs: match[2], raw: match[0] });
  }
  return blocks;
}

class ConflictModal extends Modal {
  private plugin: TidePlugin;
  private file: TFile;
  private content = "";
  private blocks: ConflictBlock[] = [];
  private index = 0;

  constructor(app: App, plugin: TidePlugin, file: TFile) {
    super(app);
    this.plugin = plugin;
    this.file = file;
    this.modalEl.addClass("tide-conflict-modal");
  }

  async onOpen() {
    this.content = await this.app.vault.read(this.file);
    this.blocks = parseConflicts(this.content);
    if (this.blocks.length === 0) {
      this.contentEl.createEl("p", { text: "No conflicts found in this file." });
      return;
    }
    this.render();
  }

  onClose() {
    this.contentEl.empty();
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();

    const block = this.blocks[this.index];
    const diff = diffLines(block.mine, block.theirs);
    const hunks = buildHunks(diff);

    const header = contentEl.createDiv({ cls: "tide-conflict-header" });
    header.createEl("span", { text: this.file.basename, cls: "tide-conflict-filename" });
    header.createEl("span", {
      text: `${this.index + 1} / ${this.blocks.length}`,
      cls: "tide-conflict-counter",
    });

    const legend = contentEl.createDiv({ cls: "tide-conflict-legend" });
    legend.createEl("span", { text: "− Your version", cls: "tide-legend-mine" });
    legend.createEl("span", { text: "+ Server version", cls: "tide-legend-theirs" });

    const diffEl = contentEl.createEl("pre", { cls: "tide-conflict-diff" });
    if (hunks.length === 0) {
      diffEl.createEl("div", { text: "(no differences detected)", cls: "tide-diff-separator" });
    } else {
      for (const item of hunks) {
        if (item.type === "separator") {
          diffEl.createEl("div", {
            text: `··· ${item.skipped} unchanged line${item.skipped === 1 ? "" : "s"} ···`,
            cls: "tide-diff-separator",
          });
        } else if (item.line) {
          const l = item.line;
          const row = diffEl.createEl("div", { cls: `tide-diff-line tide-diff-${l.type}` });
          row.createEl("span", {
            text: l.type === "mine" ? "−" : l.type === "theirs" ? "+" : " ",
            cls: "tide-diff-prefix",
          });
          row.createEl("span", { text: l.text });
        }
      }
    }

    const footer = contentEl.createDiv({ cls: "tide-conflict-footer" });

    const keepMine = footer.createEl("button", { text: "Keep mine", cls: "tide-btn-mine" });
    keepMine.addEventListener("click", () => { void this.choose("mine"); });

    const keepTheirs = footer.createEl("button", { text: "Keep theirs", cls: "tide-btn-theirs" });
    keepTheirs.addEventListener("click", () => { void this.choose("theirs"); });
  }

  private async choose(side: "mine" | "theirs") {
    const block = this.blocks[this.index];
    const replacement = side === "mine" ? block.mine : block.theirs;
    this.content = this.content.replace(block.raw, replacement);
    this.blocks.splice(this.index, 1);

    if (this.blocks.length === 0) {
      await this.app.vault.modify(this.file, this.content);
      this.plugin.pendingPush.add(this.file.path);
      this.close();
      new Notice(`Tide: all conflicts resolved in "${this.file.basename}" — syncing…`);
      void this.plugin.runSync();
    } else {
      if (this.index >= this.blocks.length) this.index = this.blocks.length - 1;
      this.render();
    }
  }
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

class TideSettingTab extends PluginSettingTab {
  plugin: TidePlugin;

  constructor(app: App, plugin: TidePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    // Branded header
    const header = containerEl.createDiv({ cls: "tide-settings-header" });
    const logoWrap = header.createDiv({ cls: "tide-settings-logo" });
    const svg = logoWrap.createSvg("svg", { attr: { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 32 32", width: "32", height: "32" } });
    svg.createSvg("rect", { attr: { width: "32", height: "32", rx: "7", fill: "#09090b" } });
    svg.createSvg("polygon", { attr: { points: "11,6 21,6 25,13 7,13", fill: "#a78bfa" } });
    svg.createSvg("polygon", { attr: { points: "7,13 11,6 16,13", fill: "#8b5cf6" } });
    svg.createSvg("polygon", { attr: { points: "21,6 25,13 16,13", fill: "#c4b5fd", opacity: "0.8" } });
    svg.createSvg("polygon", { attr: { points: "7,13 16,13 16,28", fill: "#6d28d9" } });
    svg.createSvg("polygon", { attr: { points: "16,13 25,13 16,28", fill: "#7c3aed" } });
    svg.createSvg("line", { attr: { x1: "7", y1: "13", x2: "25", y2: "13", stroke: "#09090b", "stroke-width": "0.8" } });
    svg.createSvg("line", { attr: { x1: "16", y1: "13", x2: "16", y2: "28", stroke: "#09090b", "stroke-width": "0.5", opacity: "0.4" } });
    const titleWrap = header.createDiv();
    titleWrap.createDiv({ text: "Tide", cls: "tide-settings-title" });
    titleWrap.createDiv({ text: "Publish your vault to sidian.app", cls: "tide-settings-subtitle" });

    // ── Account ──────────────────────────────────────────────────────────────
    new Setting(containerEl).setName("Account").setHeading();

    new Setting(containerEl)
      .setName("API key")
      .setDesc("Found in your Sidian dashboard under Settings → API")
      .addText((text) => {
        text
          .setPlaceholder("sidian_…")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (v) => { this.plugin.settings.apiKey = v.trim(); await this.plugin.saveSettings(); });
        text.inputEl.type = "password";
      });

    new Setting(containerEl)
      .setName("Site ID")
      .setDesc("The Sidian site to sync this vault to")
      .addText((text) =>
        text
          .setPlaceholder("cuid…")
          .setValue(this.plugin.settings.siteId)
          .onChange(async (v) => { this.plugin.settings.siteId = v.trim(); await this.plugin.saveSettings(); })
      );

    const statusSetting = new Setting(containerEl)
      .setName("Connection")
      .setDesc("—")
      .addButton((btn) =>
        btn.setButtonText("Test").onClick(async () => {
          btn.setButtonText("…").setDisabled(true);
          try {
            const info = await this.plugin.fetchStatus();
            if (info) {
              statusSetting.setDesc(`✓ Connected — ${info.site.name} · ${info.user.plan} plan`);
            } else {
              statusSetting.setDesc("✗ Could not connect — check API key and Site ID");
            }
          } finally {
            btn.setButtonText("Test").setDisabled(false);
          }
        })
      );

    if (this.plugin.settings.apiKey && this.plugin.settings.siteId) {
      void this.plugin.fetchStatus().then((info) => {
        if (info) statusSetting.setDesc(`✓ ${info.site.name} · ${info.user.plan} plan`);
        else statusSetting.setDesc("✗ Invalid credentials");
      });
    }

    // ── Device ───────────────────────────────────────────────────────────────
    new Setting(containerEl).setName("This device").setHeading();

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Shown in your Sidian dashboard")
      .addText((text) =>
        text
          .setPlaceholder(`Obsidian (${getPlatformName()})`)
          .setValue(this.plugin.settings.deviceLabel)
          .onChange(async (v) => { this.plugin.settings.deviceLabel = v; await this.plugin.saveSettings(); })
      );

    // ── Sync behaviour ───────────────────────────────────────────────────────
    new Setting(containerEl).setName("Sync").setHeading();

    new Setting(containerEl)
      .setName("Background auto-sync")
      .setDesc("Automatically push pending changes and pull from other devices on an interval")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoSync)
          .onChange(async (v) => { this.plugin.settings.autoSync = v; await this.plugin.saveSettings(); })
      );

    new Setting(containerEl)
      .setName("Sync interval (minutes)")
      .setDesc("Background sync frequency (requires restart to apply)")
      .addText((text) =>
        text
          .setPlaceholder("5")
          .setValue(String(this.plugin.settings.syncIntervalMinutes))
          .onChange(async (v) => {
            const n = parseInt(v);
            if (!isNaN(n) && n > 0) {
              this.plugin.settings.syncIntervalMinutes = n;
              await this.plugin.saveSettings();
            }
          })
      );

    // ── Selective sync ───────────────────────────────────────────────────────
    new Setting(containerEl).setName("Selective sync").setHeading();

    new Setting(containerEl)
      .setName("Include folders")
      .setDesc("Only sync these folders (comma-separated). Leave empty to sync everything.")
      .addText((text) =>
        text
          .setPlaceholder("Work, Projects/Active")
          .setValue(this.plugin.settings.includeFolders)
          .onChange(async (v) => { this.plugin.settings.includeFolders = v; await this.plugin.saveSettings(); })
      );

    new Setting(containerEl)
      .setName("Exclude folders")
      .setDesc("Never sync these folders (comma-separated)")
      .addText((text) =>
        text
          .setPlaceholder("Private, Archive")
          .setValue(this.plugin.settings.excludeFolders)
          .onChange(async (v) => { this.plugin.settings.excludeFolders = v; await this.plugin.saveSettings(); })
      );

    // ── Status & actions ─────────────────────────────────────────────────────
    new Setting(containerEl).setName("Status").setHeading();

    void this.plugin.getSyncState().then((state) => {
      const lastSync = state.lastSyncAt
        ? new Date(state.lastSyncAt).toLocaleString()
        : "Never";

      const statParts: string[] = [];
      if (state.lastPushed > 0) statParts.push(`↑ ${state.lastPushed}`);
      if (state.lastPulled > 0) statParts.push(`↓ ${state.lastPulled}`);
      if (state.lastErrors > 0) statParts.push(`${state.lastErrors} error(s)`);
      const statSuffix = statParts.length > 0 ? ` — ${statParts.join(", ")}` : "";

      new Setting(containerEl)
        .setName("Last sync")
        .setDesc(`${lastSync}${statSuffix}`)
        .addButton((btn) =>
          btn.setButtonText("Publish now").onClick(() => { new PublishModal(this.app, this.plugin).open(); })
        );

      new Setting(containerEl)
        .setName("Full sync")
        .setDesc("Reset cursor and re-upload everything from scratch")
        .addButton((btn) =>
          btn.setButtonText("Reset & sync").setWarning().onClick(() => { void this.plugin.runSync({ fullPush: true, manual: true }); })
        );
    });
  }
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

async function sha256(text: string): Promise<string> {
  const buf = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Binary(buffer: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function isBinaryExtension(ext: string): boolean {
  return ext.toLowerCase() in BINARY_MIME;
}

function conflictCopyPath(path: string, isoTimestamp: string): string {
  const safe = isoTimestamp.replace(/[:.]/g, "-").replace("Z", "");
  const dot = path.lastIndexOf(".");
  if (dot === -1) return `${path}.conflict-${safe}`;
  return `${path.slice(0, dot)}.conflict-${safe}${path.slice(dot)}`;
}
