const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { sanitizedUrl } = require('./browser-text.cjs');

const error = (code, message) => Object.assign(new Error(message), { code });
const taskKey = task => createHash('sha256').update(String(task)).digest('hex');

class BrowserWorkspaceData {
  constructor(options = {}) {
    this.file = options.userDataPath ? path.join(options.userDataPath, 'browser-workspaces.json') : null;
    this.profileRoot = options.userDataPath ? path.join(options.userDataPath, 'browser-profiles') : null;
    this.electronSession = options.session;
    this.safeStorage = options.safeStorage;
    this.dialog = options.dialog || {};
    this.onChange = options.onChange || (() => {});
    this.stopExternalProfile = options.stopExternalProfile || (async () => {});
    this.cleaning = new Set();
    this.creating = new Map();
    this.generations = new Map();
    this.pages = new Map();
    this.sessions = new WeakSet();
    this.transfers = new Map();
    this.tasks = {};
    try {
      const stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const decoded = stored.encrypted ? JSON.parse(this.safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'))) : stored;
      if (decoded.version === 1 && decoded.tasks && typeof decoded.tasks === 'object') this.tasks = decoded.tasks;
    } catch (failure) {
      if (this.file && fs.existsSync(this.file)) {
        fs.copyFileSync(this.file, `${this.file}.unreadable-${Date.now()}`);
        this.readError = 'Saved browser state could not be read; the previous file has been preserved.';
      }
    }
  }

  encrypted() {
    return this.safeStorage?.isEncryptionAvailable?.() === true && this.safeStorage?.getSelectedStorageBackend?.() !== 'basic_text';
  }

  task(owner) {
    return this.tasks[taskKey(owner)] ||= { retain: true, partitions: [], recovery: {} };
  }

  assertReady(owner) {
    if (this.cleaning.has(owner)) throw error('browser_data_cleanup_in_progress', 'Browser data for this task is being cleared. Retry when cleanup finishes.');
    if (this.task(owner).cleanup_pending) throw error('browser_data_cleanup_pending', `Browser login data could not be cleared: ${this.task(owner).cleanup_error || 'profile is locked'}. Close the dedicated browser and retry Clear task data.`);
  }

  async createGuarded(owner, create, discard) {
    this.assertReady(owner);
    const generation = this.generations.get(owner) || 0;
    let done;
    const pending = new Promise(resolve => { done = resolve; });
    const active = this.creating.get(owner) || new Set();
    this.creating.set(owner, active);
    active.add(pending);
    try {
      const resource = await create();
      try {
        this.assertReady(owner);
        if ((this.generations.get(owner) || 0) !== generation) throw error('browser_data_cleanup_in_progress', 'Browser creation was superseded by data cleanup. Retry after cleanup.');
        return resource;
      } catch (failure) { await discard(resource); throw failure; }
    } finally {
      active.delete(pending); done();
      if (!active.size) this.creating.delete(owner);
    }
  }

  async beginCleanup(owner) {
    if (this.cleaning.has(owner)) throw error('browser_data_cleanup_in_progress', 'Browser data cleanup is already running for this task.');
    this.cleaning.add(owner);
    this.generations.set(owner, (this.generations.get(owner) || 0) + 1);
    await Promise.all([...(this.creating.get(owner) || [])]);
  }

  save() {
    if (!this.file) return;
    const serialized = JSON.stringify({ version: 1, tasks: this.tasks });
    const content = this.encrypted() ? JSON.stringify({ version: 1, encrypted: this.safeStorage.encryptString(serialized).toString('base64') }) : serialized;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  track(owner, partition, session, contents) {
    if (!partition || !session || !contents) return;
    const task = this.task(owner);
    if (!task.partitions.includes(partition)) { task.partitions.push(partition); this.saveRecovery(); }
    this.pages.set(contents, owner);
    contents.once?.('destroyed', () => this.pages.delete(contents));
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    session.on('will-download', (event, item, page) => {
      const taskId = this.pages.get(page);
      if (!taskId) { event.preventDefault(); return; }
      const record = { id: randomUUID(), filename: path.basename(item.getFilename()), state: 'progressing', received_bytes: 0, total_bytes: item.getTotalBytes(), created_at: new Date().toISOString() };
      const transfers = this.transfers.get(taskId) || [];
      transfers.push(record);
      while (transfers.length > 50) transfers.shift();
      this.transfers.set(taskId, transfers);
      item.setSaveDialogOptions?.({ title: 'Save browser download', defaultPath: record.filename });
      item.on('updated', (_event, state) => { record.state = state; record.received_bytes = item.getReceivedBytes(); this.onChange(taskId); });
      item.once('done', (_event, state) => { record.state = state; record.received_bytes = item.getReceivedBytes(); this.onChange(taskId); });
      this.onChange(taskId);
    });
  }

  downloads(owner) { return (this.transfers.get(owner) || []).map(record => ({ ...record })); }

  remember(owner, id, snapshot) {
    if (this.suspended || this.cleaning.has(owner)) return;
    const tabs = (snapshot.tabs || []).slice(0, 12).flatMap((tab, index) => {
      try {
        const parsed = new URL(tab.url);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return [];
        return [{ url: this.encrypted() ? parsed.href : sanitizedUrl(parsed.href), original_index: index }];
      } catch { return []; }
    });
    if (!tabs.length) return;
    const activeIndex = Math.max(0, tabs.findLastIndex(tab => tab.original_index <= (Number(snapshot.active_index) || 0)));
    const next = { ...snapshot, tabs: tabs.map(({ url }) => ({ url })), active_index: activeIndex };
    if (JSON.stringify(this.task(owner).recovery[id]) === JSON.stringify(next)) return;
    this.task(owner).recovery[id] = next;
    this.saveRecovery();
  }

  saveRecovery() {
    try { this.save(); this.writeError = null; }
    catch (failure) { this.writeError = failure.message; }
  }

  forget(owner, id) {
    if (this.suspended) return;
    delete this.task(owner).recovery[id];
    this.saveRecovery();
  }

  recovery(owner) { this.assertReady(owner); return Object.entries(this.task(owner).recovery).map(([id, snapshot]) => ({ ...snapshot, id })); }

  setRetention(owner, retain) {
    if (typeof retain !== 'boolean') throw error('browser_retention_invalid', 'Choose whether this task keeps login data.');
    this.task(owner).retain = retain;
    this.save();
  }

  externalProfile(owner, mode) {
    if (!['chrome', 'edge'].includes(mode) || !this.profileRoot) throw error('browser_profile_invalid', 'Unknown task browser profile.');
    const task = this.task(owner);
    task.external_modes ||= [];
    if (!task.external_modes.includes(mode)) { task.external_modes.push(mode); this.save(); }
    return path.join(this.profileRoot, mode, taskKey(owner).slice(0, 32));
  }

  externalModes(owner) { return [...(this.task(owner).external_modes || [])]; }

  async clearExternal(owner) {
    for (const mode of this.task(owner).external_modes || []) {
      const target = this.externalProfile(owner, mode);
      this.assertProfilePath(target);
      await this.stopExternalProfile(target, mode);
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  assertProfilePath(target) {
    const root = fs.existsSync(this.profileRoot) ? fs.realpathSync(this.profileRoot) : path.resolve(this.profileRoot);
    const resolved = fs.existsSync(target) ? fs.realpathSync(target) : path.resolve(target);
    if (!resolved.startsWith(`${root}${path.sep}`)) throw error('browser_profile_invalid', 'Profile is outside the task browser directory.');
  }

  async profile(owner) {
    const task = this.task(owner);
    const sites = new Set();
    for (const partition of task.partitions) {
      const cookies = await this.electronSession?.fromPartition(partition)?.cookies?.get({});
      for (const cookie of cookies || []) sites.add(cookie.domain.replace(/^\./, ''));
    }
    return { retain: task.retain, profiles: task.partitions.length + (task.external_modes?.length || 0), sites: [...sites].sort(), recovery_count: Object.keys(task.recovery).length, downloads: this.downloads(owner), ...((task.cleanup_error || this.readError || this.writeError) ? { error: task.cleanup_error || this.readError || this.writeError } : {}) };
  }

  async clear(owner, origin) {
    const target = origin ? new URL(origin).origin : null;
    if (target && !['http:', 'https:'].includes(new URL(target).protocol)) throw error('browser_origin_invalid', 'Choose an HTTP or HTTPS site.');
    const task = this.task(owner);
    for (const partition of task.partitions) {
      const session = this.electronSession?.fromPartition(partition);
      if (!session?.clearStorageData) throw error('browser_data_unavailable', 'This browser profile cannot be cleared by this runtime.');
      await session.clearStorageData(target ? { origin: target } : {});
      if (!target) await session.clearCache();
    }
    if (!target) { await this.clearExternal(owner); task.recovery = {}; delete task.cleanup_pending; delete task.cleanup_error; }
    this.save();
  }

  async clearEphemeral() {
    for (const [key, task] of Object.entries(this.tasks)) {
      if (task.retain !== false) continue;
      task.cleanup_pending = true;
      try {
      for (const partition of task.partitions) {
        const session = this.electronSession?.fromPartition(partition);
        await session?.clearStorageData({});
        await session?.clearCache?.();
      }
      for (const mode of task.external_modes || []) {
        if (!['chrome', 'edge'].includes(mode) || !/^[a-f0-9]{64}$/.test(key)) throw error('browser_profile_invalid', 'Unknown saved task profile.');
        const target = path.join(this.profileRoot, mode, key.slice(0, 32));
        this.assertProfilePath(target);
        await this.stopExternalProfile(target, mode);
        await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      task.recovery = {};
      delete task.cleanup_pending;
      delete task.cleanup_error;
      } catch (failure) { task.cleanup_error = failure.message; }
    }
    this.saveRecovery();
  }

  async upload(automation, ref, assertActive) {
    if (!automation.send || !automation.callOn) throw error('browser_upload_unsupported', 'File upload requires the browser debugger driver.');
    const entry = automation.requireRef(ref);
    const kind = await automation.callOn(entry, 'function() { return { file: this.tagName === "INPUT" && this.type === "file", multiple: this.multiple }; }');
    if (!kind?.file) throw error('browser_file_input_required', 'Choose a file input from a fresh browser snapshot.');
    assertActive();
    if (!this.dialog.showOpenDialog) throw error('browser_upload_unavailable', 'The native file chooser is unavailable.');
    const choice = await this.dialog.showOpenDialog({ title: 'Choose files to upload to this webpage', properties: ['openFile', ...(kind.multiple ? ['multiSelections'] : [])] });
    assertActive();
    if (choice.canceled || !choice.filePaths?.length) return { ok: true, cancelled: true, file_count: 0 };
    const current = automation.requireRef(ref);
    if (current !== entry) throw error('browser_ref_stale', 'The page changed while choosing a file. Take another snapshot.');
    const files = choice.filePaths.map(file => fs.realpathSync(file));
    if (files.some(file => !fs.statSync(file).isFile())) throw error('browser_file_invalid', 'Only regular files can be uploaded.');
    await automation.send('DOM.setFileInputFiles', { backendNodeId: entry.backendNodeId, files }, { sessionId: entry.sessionId || automation.sessionId });
    return { ok: true, file_count: files.length, filenames: files.map(file => path.basename(file)) };
  }
}

module.exports = { BrowserWorkspaceData };
