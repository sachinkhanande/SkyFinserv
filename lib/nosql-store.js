/**
 * SkyFinserv Per-Record Atomic JSON NoSQL Store
 * ─────────────────────────────────────────────
 * Stores every collection inside a user-selected local folder (<selectedFolder>/nosql_db/)
 * using crash-safe atomic writes (temp file + rename).
 *
 * Layout:
 *   <selectedFolder>/nosql_db/
 *   ├── _meta.json
 *   ├── applications/<appNo>.json
 *   ├── dm_records/<appId_or_id>.json
 *   ├── financial_datasheets/<appId_or_id>.json
 *   ├── bank_products.json
 *   ├── users.json
 *   ├── audit_log.json
 *   └── settings.json
 *
 * Works in Hybrid Mode (live mirror alongside MySQL) OR Standalone Offline Mode (zero MySQL needed).
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const APPDATA_CONFIG_DIR = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'SkyFinserv'
);
const POINTER_FILE = path.join(APPDATA_CONFIG_DIR, 'storage_config.json');

let _baseFolder = '';
let _dbDir = '';
let _lastSyncedAt = null;

function sanitizeFolderPath(p) {
  if (!p || typeof p !== 'string') return '';
  let clean = p.trim().replace(/^["']|["']$/g, '');
  clean = clean.replace(/\\\\+/g, '\\');
  if (clean.length > 3) clean = clean.replace(/[\\/]+$/, '');
  return clean;
}

function safeFileKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'item_' + Date.now();
  return s.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function ensureDir(dir) {
  if (!dir) return;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Atomic JSON write: write to temp file in same directory, then rename.
 * Prevents file corruption if power fails mid-write.
 */
function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Windows antivirus / indexer can briefly lock target on rename; safe copy fallback
    try {
      fs.copyFileSync(tmpPath, filePath);
      fs.unlinkSync(tmpPath);
    } catch (fallbackErr) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
      throw fallbackErr;
    }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function loadPointerConfig() {
  return readJsonSafe(POINTER_FILE, {});
}

function savePointerConfig(patch) {
  try {
    const cur = loadPointerConfig();
    const merged = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    atomicWriteJson(POINTER_FILE, merged);
    return merged;
  } catch (err) {
    console.warn('[NoSQL] Could not persist pointer config:', err.message);
    return patch;
  }
}

function resolveDbDir(folderPath) {
  const clean = sanitizeFolderPath(folderPath);
  if (!clean) return '';
  if (path.basename(clean).toLowerCase() === 'nosql_db') return clean;
  return path.join(clean, 'nosql_db');
}

function colDir(name) {
  if (!_dbDir) throw new Error('NoSQL store not initialized');
  const d = path.join(_dbDir, name);
  ensureDir(d);
  return d;
}

function colFile(name) {
  if (!_dbDir) throw new Error('NoSQL store not initialized');
  ensureDir(_dbDir);
  return path.join(_dbDir, name);
}

function writeMeta() {
  if (!_dbDir) return;
  try {
    const meta = {
      engine: 'SkyFinserv Atomic JSON NoSQL',
      version: 1,
      baseFolder: _baseFolder,
      dbDir: _dbDir,
      lastSyncedAt: _lastSyncedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    atomicWriteJson(colFile('_meta.json'), meta);
  } catch (_) {}
}

/**
 * Initialize or switch the NoSQL folder path.
 */
function init(folderPath, options = {}) {
  const ptr = loadPointerConfig();
  const chosen = sanitizeFolderPath(folderPath || ptr.nosqlFolder || options.fallbackFolder || '');
  if (!chosen) return null;

  _baseFolder = path.basename(chosen).toLowerCase() === 'nosql_db' ? path.dirname(chosen) : chosen;
  _dbDir = resolveDbDir(chosen);

  ensureDir(_dbDir);
  ensureDir(path.join(_dbDir, 'applications'));
  ensureDir(path.join(_dbDir, 'dm_records'));
  ensureDir(path.join(_dbDir, 'financial_datasheets'));

  if (options.persistPointer !== false) {
    savePointerConfig({ nosqlFolder: _baseFolder, dbDir: _dbDir });
  }
  const existingMeta = readJsonSafe(colFile('_meta.json'), null);
  if (existingMeta && existingMeta.lastSyncedAt) {
    _lastSyncedAt = existingMeta.lastSyncedAt;
  }
  writeMeta();
  return { baseFolder: _baseFolder, dbDir: _dbDir };
}

function getBaseFolder() { return _baseFolder; }
function getDbDir() { return _dbDir; }
function isReady() { return Boolean(_dbDir && fs.existsSync(_dbDir)); }

function listPerRecordCollection(colName) {
  if (!isReady()) return [];
  const dir = colDir(colName);
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const obj = readJsonSafe(path.join(dir, f), null);
    if (obj && typeof obj === 'object') out.push(obj);
  }
  return out;
}

function calcDirBytes(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) total += calcDirBytes(full);
      else {
        try { total += fs.statSync(full).size; } catch (_) {}
      }
    }
  } catch (_) {}
  return total;
}

// ─── APPLICATIONS COLLECTION (1 atomic JSON per application) ─────────────────
function listApplications() {
  const items = listPerRecordCollection('applications');
  return items.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
}

function getApplication(idOrAppNo) {
  const target = String(idOrAppNo || '').trim();
  if (!target || !isReady()) return null;
  const direct = path.join(colDir('applications'), `${safeFileKey(target)}.json`);
  const foundDirect = readJsonSafe(direct, null);
  if (foundDirect) return foundDirect;
  return listApplications().find(a => String(a.appNo) === target || String(a.id) === target) || null;
}

function saveApplication(appObj, encryptedAadhaar = null) {
  if (!isReady() || !appObj) return null;
  const appNo = String(appObj.appNo || appObj.app_no || '').trim();
  if (!appNo) return null;
  const existing = getApplication(appNo);
  const id = String(appObj.id || (existing && existing.id) || Date.now());
  const createdAt = Number(appObj.createdAt || (existing && existing.createdAt) || Date.now());
  // Store Aadhaar encrypted on disk if provided; never write raw plaintext when encrypted form exists
  const doc = {
    ...(existing || {}),
    ...appObj,
    id,
    appNo,
    createdAt,
    updatedAt: new Date().toISOString()
  };
  if (encryptedAadhaar !== null && encryptedAadhaar !== undefined) {
    doc._aadhaarEnc = encryptedAadhaar;
    delete doc.aadhaar;
  }
  atomicWriteJson(path.join(colDir('applications'), `${safeFileKey(appNo)}.json`), doc);
  return doc;
}

function patchApplicationStatus(idOrAppNo, status) {
  const app = getApplication(idOrAppNo);
  if (!app) return null;
  app.status = status;
  app.updatedAt = new Date().toISOString();
  atomicWriteJson(path.join(colDir('applications'), `${safeFileKey(app.appNo)}.json`), app);
  return app;
}

function patchApplicationTracking(idOrAppNo, trackingObj) {
  const app = getApplication(idOrAppNo);
  if (!app) return null;
  app.tracking = { ...(app.tracking || {}), ...(trackingObj || {}) };
  app.updatedAt = new Date().toISOString();
  atomicWriteJson(path.join(colDir('applications'), `${safeFileKey(app.appNo)}.json`), app);
  return app;
}

function deleteApplication(targets) {
  if (!isReady()) return 0;
  const list = Array.isArray(targets) ? targets : [targets];
  const set = new Set(list.map(t => String(t || '').trim()).filter(Boolean));
  if (!set.size) return 0;

  let removed = 0;
  const dir = colDir('applications');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(dir, f);
    const obj = readJsonSafe(full, null);
    const base = f.replace(/\.json$/i, '');
    const hit = set.has(base) || (obj && (set.has(String(obj.appNo || '')) || set.has(String(obj.id || ''))));
    if (hit) {
      try { fs.unlinkSync(full); removed++; } catch (_) {}
    }
  }
  // Also remove linked DM records and CAM datasheets
  for (const t of set) {
    deleteDmRecord(t);
    deleteDatasheet(t);
  }
  return removed;
}

// ─── DM RECORDS COLLECTION (1 atomic JSON per pipeline record) ───────────────
function listDmRecords() {
  const items = listPerRecordCollection('dm_records');
  return items.sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
}

function saveDmRecord(dmObj) {
  if (!isReady() || !dmObj) return null;
  const key = String(dmObj.appId || dmObj.app_id || dmObj.id || Date.now()).trim();
  const id = dmObj.id || Date.now();
  const doc = { ...dmObj, id, updatedAt: new Date().toISOString() };
  atomicWriteJson(path.join(colDir('dm_records'), `${safeFileKey(key)}.json`), doc);
  return doc;
}

function deleteDmRecord(idOrAppId) {
  if (!isReady()) return 0;
  const target = String(idOrAppId || '').trim();
  if (!target) return 0;
  const dir = colDir('dm_records');
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(dir, f);
    const obj = readJsonSafe(full, null);
    const base = f.replace(/\.json$/i, '');
    if (base === safeFileKey(target) || (obj && (String(obj.id || '') === target || String(obj.appId || obj.app_id || '') === target))) {
      try { fs.unlinkSync(full); removed++; } catch (_) {}
    }
  }
  return removed;
}

// ─── FINANCIAL DATASHEETS (CAM) COLLECTION ───────────────────────────────────
function listDatasheets() {
  const items = listPerRecordCollection('financial_datasheets');
  return items.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
}

function saveDatasheet(sheetObj) {
  if (!isReady() || !sheetObj) return null;
  const key = String(sheetObj.applicationId || sheetObj.application_id || sheetObj.id || 'default').trim();
  const id = sheetObj.id || Date.now();
  const doc = {
    id,
    title: sheetObj.title || 'Financial Datasheet',
    applicationId: sheetObj.applicationId || sheetObj.application_id || '',
    datasheet: sheetObj.datasheet || {},
    createdAt: sheetObj.createdAt || new Date().toISOString(),
    updatedAt: sheetObj.updatedAt || new Date().toISOString()
  };
  atomicWriteJson(path.join(colDir('financial_datasheets'), `${safeFileKey(key)}.json`), doc);
  return doc;
}

function deleteDatasheet(idOrAppId) {
  if (!isReady()) return 0;
  const target = String(idOrAppId || '').trim();
  if (!target) return 0;
  const dir = colDir('financial_datasheets');
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const full = path.join(dir, f);
    const obj = readJsonSafe(full, null);
    const base = f.replace(/\.json$/i, '');
    if (base === safeFileKey(target) || (obj && (String(obj.id || '') === target || String(obj.applicationId || '') === target))) {
      try { fs.unlinkSync(full); removed++; } catch (_) {}
    }
  }
  return removed;
}

// ─── BANK PRODUCTS COLLECTION ────────────────────────────────────────────────
function listBankProducts() {
  if (!isReady()) return [];
  return readJsonSafe(colFile('bank_products.json'), []);
}

function setBankProducts(rows) {
  if (!isReady()) return;
  atomicWriteJson(colFile('bank_products.json'), Array.isArray(rows) ? rows : []);
}

function upsertBankProduct(policy) {
  const all = listBankProducts();
  const id = Number(policy.id) || (all.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1);
  const rec = { ...policy, id, is_active: 1 };
  const idx = all.findIndex(r => Number(r.id) === id);
  if (idx >= 0) all[idx] = { ...all[idx], ...rec };
  else all.push(rec);
  setBankProducts(all);
  return rec;
}

function deleteBankProduct(id) {
  const target = Number(id);
  const all = listBankProducts().filter(r => Number(r.id) !== target);
  setBankProducts(all);
}

// ─── USERS COLLECTION ────────────────────────────────────────────────────────
function listUsers() {
  if (!isReady()) return [];
  return readJsonSafe(colFile('users.json'), []);
}

function setUsers(rows) {
  if (!isReady()) return;
  atomicWriteJson(colFile('users.json'), Array.isArray(rows) ? rows : []);
}

function upsertUser(userObj) {
  const all = listUsers();
  const key = String(userObj.user_id || userObj.userId || '').toLowerCase();
  const idx = all.findIndex(u => String(u.user_id || '').toLowerCase() === key);
  if (idx >= 0) all[idx] = { ...all[idx], ...userObj };
  else all.unshift({ id: all.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1, ...userObj });
  setUsers(all);
}

function deleteUser(idOrUserId) {
  const t = String(idOrUserId || '').trim().toLowerCase();
  const all = listUsers().filter(u => String(u.id) !== t && String(u.user_id || '').toLowerCase() !== t);
  setUsers(all);
}

// ─── AUDIT LOG COLLECTION ────────────────────────────────────────────────────
function listAuditLogs(limit = 300) {
  if (!isReady()) return [];
  const all = readJsonSafe(colFile('audit_log.json'), []);
  return Array.isArray(all) ? all.slice(0, limit) : [];
}

function appendAudit(entry) {
  if (!isReady()) return;
  try {
    const all = readJsonSafe(colFile('audit_log.json'), []);
    const item = {
      id: Date.now(),
      admin_user: entry.admin_user || 'system',
      action: entry.action || '',
      detail: entry.detail || '',
      ip_address: entry.ip_address || '',
      created_at: new Date().toISOString()
    };
    const next = [item, ...(Array.isArray(all) ? all : [])].slice(0, 1000);
    atomicWriteJson(colFile('audit_log.json'), next);
  } catch (_) {}
}

function setAuditLogs(rows) {
  if (!isReady()) return;
  atomicWriteJson(colFile('audit_log.json'), (Array.isArray(rows) ? rows : []).slice(0, 1000));
}

function clearAuditLogs() {
  if (!isReady()) return;
  atomicWriteJson(colFile('audit_log.json'), []);
}

// ─── SETTINGS COLLECTION ─────────────────────────────────────────────────────
function getSettings() {
  if (!isReady()) return {};
  return readJsonSafe(colFile('settings.json'), {});
}

function saveSettings(partial) {
  if (!isReady()) return {};
  const merged = { ...getSettings(), ...(partial || {}), updatedAt: new Date().toISOString() };
  atomicWriteJson(colFile('settings.json'), merged);
  return merged;
}

// ─── FULL MIRROR FROM MYSQL SNAPSHOT ─────────────────────────────────────────
function mirrorFullSnapshot({ applications = [], dmRecords = [], datasheets = [], bankProducts = [], users = [], auditLogs = [], settings = null }) {
  if (!isReady()) return null;

  // Sync applications (remove stale files no longer in MySQL, write current)
  const appDir = colDir('applications');
  const activeAppFiles = new Set();
  for (const item of applications) {
    const appObj = item.app || item;
    const encAadhaar = item.encryptedAadhaar !== undefined ? item.encryptedAadhaar : null;
    if (!appObj || !appObj.appNo) continue;
    const fname = `${safeFileKey(appObj.appNo)}.json`;
    activeAppFiles.add(fname.toLowerCase());
    saveApplication(appObj, encAadhaar);
  }
  for (const f of fs.readdirSync(appDir)) {
    if (f.endsWith('.json') && !activeAppFiles.has(f.toLowerCase())) {
      try { fs.unlinkSync(path.join(appDir, f)); } catch (_) {}
    }
  }

  // Sync DM records
  const dmDir = colDir('dm_records');
  const activeDmFiles = new Set();
  for (const dm of dmRecords) {
    const key = String(dm.appId || dm.app_id || dm.id || '').trim();
    if (!key) continue;
    const fname = `${safeFileKey(key)}.json`;
    activeDmFiles.add(fname.toLowerCase());
    saveDmRecord(dm);
  }
  for (const f of fs.readdirSync(dmDir)) {
    if (f.endsWith('.json') && !activeDmFiles.has(f.toLowerCase())) {
      try { fs.unlinkSync(path.join(dmDir, f)); } catch (_) {}
    }
  }

  // Sync Financial Datasheets (CAM)
  const dsDir = colDir('financial_datasheets');
  const activeDsFiles = new Set();
  for (const sh of datasheets) {
    const key = String(sh.applicationId || sh.application_id || sh.id || 'default').trim();
    const fname = `${safeFileKey(key)}.json`;
    activeDsFiles.add(fname.toLowerCase());
    saveDatasheet(sh);
  }
  for (const f of fs.readdirSync(dsDir)) {
    if (f.endsWith('.json') && !activeDsFiles.has(f.toLowerCase())) {
      try { fs.unlinkSync(path.join(dsDir, f)); } catch (_) {}
    }
  }

  if (Array.isArray(bankProducts)) setBankProducts(bankProducts);
  if (Array.isArray(users)) setUsers(users);
  if (Array.isArray(auditLogs)) setAuditLogs(auditLogs);
  if (settings && typeof settings === 'object') saveSettings(settings);

  _lastSyncedAt = new Date().toISOString();
  writeMeta();
  return getStatus();
}

function getStatus(mysqlConnected = false) {
  const ready = isReady();
  const counts = ready ? {
    applications: listApplications().length,
    dmRecords: listDmRecords().length,
    datasheets: listDatasheets().length,
    bankProducts: listBankProducts().length,
    users: listUsers().length,
    auditLogs: listAuditLogs(1000).length
  } : { applications: 0, dmRecords: 0, datasheets: 0, bankProducts: 0, users: 0, auditLogs: 0 };

  return {
    enabled: ready,
    mode: mysqlConnected ? 'hybrid' : (ready ? 'nosql-only' : 'unconfigured'),
    mysqlConnected: Boolean(mysqlConnected),
    baseFolder: _baseFolder,
    dbDir: _dbDir,
    pointerFile: POINTER_FILE,
    lastSyncedAt: _lastSyncedAt,
    diskSizeKB: ready ? Math.round((calcDirBytes(_dbDir) / 1024) * 10) / 10 : 0,
    counts
  };
}

module.exports = {
  init,
  isReady,
  getBaseFolder,
  getDbDir,
  getStatus,
  loadPointerConfig,
  savePointerConfig,
  sanitizeFolderPath,
  listApplications,
  getApplication,
  saveApplication,
  patchApplicationStatus,
  patchApplicationTracking,
  deleteApplication,
  listDmRecords,
  saveDmRecord,
  deleteDmRecord,
  listDatasheets,
  saveDatasheet,
  deleteDatasheet,
  listBankProducts,
  setBankProducts,
  upsertBankProduct,
  deleteBankProduct,
  listUsers,
  setUsers,
  upsertUser,
  deleteUser,
  listAuditLogs,
  appendAudit,
  setAuditLogs,
  clearAuditLogs,
  getSettings,
  saveSettings,
  mirrorFullSnapshot
};
