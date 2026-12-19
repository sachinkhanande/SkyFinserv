/*
  SkyFinserv — Loan Application Intake Server
  Auto-creates the database and all tables on first run.
  Run: node server.js
*/

require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const XLSX = require('xlsx');
const os = require('os');
const nosqlStore = require('./lib/nosql-store');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Lightweight built-in gzip/deflate compression (no extra npm dependency) ─
const COMPRESSIBLE_RE = /text\/|javascript|json|xml|svg/i;
app.use((req, res, next) => {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (req.method === 'HEAD' || !/\b(gzip|deflate)\b/i.test(acceptEncoding)) {
    return next();
  }
  const useGzip = /\bgzip\b/i.test(acceptEncoding);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const chunks = [];
  let decided = false;
  let passthrough = false;

  function decide() {
    if (decided) return;
    decided = true;
    const ct = String(res.getHeader('Content-Type') || '');
    const ce = res.getHeader('Content-Encoding');
    if (ce || !COMPRESSIBLE_RE.test(ct) || res.statusCode === 204 || res.statusCode === 304) {
      passthrough = true;
    }
  }

  res.write = (chunk, encoding, cb) => {
    decide();
    if (passthrough) return origWrite(chunk, encoding, cb);
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    if (typeof cb === 'function') cb();
    return true;
  };

  res.end = (chunk, encoding, cb) => {
    decide();
    if (passthrough) return origEnd(chunk, encoding, cb);
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    const raw = Buffer.concat(chunks);
    if (raw.length < 1024) {
      return origEnd(raw, cb);
    }
    const compress = useGzip ? zlib.gzip : zlib.deflate;
    compress(raw, { level: 6 }, (err, compressed) => {
      if (err) return origEnd(raw, cb);
      res.setHeader('Content-Encoding', useGzip ? 'gzip' : 'deflate');
      res.setHeader('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      res.setHeader('Content-Length', compressed.length);
      origEnd(compressed, cb);
    });
  };
  next();
});

app.use((req, res, next) => {
  if (req.path.startsWith('/lib/')) {
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  } else {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Helper to safely parse comma-formatted numeric strings (e.g. 25,00,000 -> 2500000)
const cleanNum = v => (v !== undefined && v !== null && v !== '') ? (Number(String(v).replace(/,/g, '').trim()) || null) : null;

// Safe integer ID parser for mixed INT / VARCHAR MySQL 8 prepared-statement lookups
const asIntId = (v) => (/^\d+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : -1);

// ─── Encryption helpers (AES-256-GCM for Aadhaar — always derives valid 32-byte key) ─
const RAW_ENC_SECRET = String(process.env.ENCRYPTION_KEY || 'skyfinserv_dev_key_32bytes_paddd!');
const ENC_KEY_BUF = Buffer.byteLength(RAW_ENC_SECRET, 'utf8') === 32
  ? Buffer.from(RAW_ENC_SECRET, 'utf8')
  : crypto.createHash('sha256').update(RAW_ENC_SECRET, 'utf8').digest();

function encrypt(text) {
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY_BUF, iv);
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}

function decrypt(ciphertext) {
  if (!ciphertext || !ciphertext.includes(':')) return ciphertext || '';
  try {
    const [ivHex, tagHex, encHex] = ciphertext.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY_BUF, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex')) + decipher.final('utf8');
  } catch {
    return ciphertext; // return as-is if not encrypted (legacy rows)
  }
}

// ─── DB pool (created after DB is guaranteed to exist) ───────────────────────
let pool;
let memoryUsers = [];
let memoryApplications = [];
let memoryDmRecords = [];

// ─── Auto-setup: create DB + tables + seed admin ─────────────────────────────
async function setupDatabase() {
  let dbHost = process.env.DB_HOST;
  let dbPort = process.env.DB_PORT ? Number(process.env.DB_PORT) : null;
  let dbUser = process.env.DB_USER;
  let dbPassword = process.env.DB_PASSWORD;
  let dbName = process.env.DB_NAME;

  // Fallback to app_settings.json if values are not provided in environment
  try {
    const settingsPath = path.join(__dirname, 'app_settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (!dbHost && parsed.db_host) dbHost = parsed.db_host;
      if (!dbPort && parsed.db_port) dbPort = Number(parsed.db_port);
      if (!dbUser && parsed.db_user) dbUser = parsed.db_user;
      if (dbPassword === undefined && parsed.db_password !== undefined) dbPassword = parsed.db_password;
      if (!dbName && parsed.db_name) dbName = parsed.db_name;
    }
  } catch (e) {
    // Ignore JSON read errors
  }

  dbHost = dbHost || 'localhost';
  dbPort = dbPort || 3306;
  dbUser = dbUser || 'root';
  dbPassword = dbPassword !== undefined ? dbPassword : 'root';
  const DB = dbName || 'skyfinserv';

  try {
    // Step 1: connect WITHOUT specifying the database so we can create it
    const root = await mysql.createConnection({
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: dbPassword,
      connectTimeout: 2000
    });

    await root.execute(
      `CREATE DATABASE IF NOT EXISTS \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await root.end();

    // Step 2: create pool pointed at our DB
    pool = mysql.createPool({
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: dbPassword,
      database: DB,
      waitForConnections: true,
      connectionLimit: 10,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
    });
    console.log(`✅ Connected to MySQL database (${dbUser}@${dbHost}:${dbPort}/${DB})`);
  } catch (err) {
    console.warn(`\n⚠️ MySQL database connection bypassed (${err.code || err.message}).`);
    console.warn(`💡 Running in Standalone Local Storage Mode (Browser IndexedDB & LocalStorage active).`);
    console.warn(`👉 To connect MySQL: update DB_USER and DB_PASSWORD in .env or app_settings.json (Current user: "${dbUser}", host: "${dbHost}:${dbPort}").\n`);
    pool = null;
    return;
  }

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      user_id        VARCHAR(50)  UNIQUE NOT NULL,
      password_hash  VARCHAR(255) NOT NULL,
      display_name   VARCHAR(100),
      application_no VARCHAR(50),
      is_permitted   TINYINT(1) DEFAULT 1,
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      approved_at    TIMESTAMP NULL
    )
  `);

  try {
    await pool.execute('ALTER TABLE users ADD COLUMN approved_at TIMESTAMP NULL');
  } catch (e) { /* Column exists */ }

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS applications (
      id                   INT AUTO_INCREMENT PRIMARY KEY,
      app_no               VARCHAR(20) UNIQUE,
      status               VARCHAR(30)  DEFAULT 'Submitted',
      created_at           BIGINT,

      applicant_role        VARCHAR(30),
      applicant_type        VARCHAR(50),
      loan_category         VARCHAR(100),
      loan_products         TEXT,
      loan_sub_category     VARCHAR(150),
      deal_type             VARCHAR(50),
      cibil_score           INT,
      credit_program        VARCHAR(100),
      assigned_product      VARCHAR(150),

      first_name            VARCHAR(100),
      middle_name           VARCHAR(100),
      last_name             VARCHAR(100),
      gender                VARCHAR(20),
      marital_status        VARCHAR(30),
      education             VARCHAR(100),
      residency_status      VARCHAR(30)  DEFAULT 'Indian',
      dob                   VARCHAR(20),
      father_name           VARCHAR(150),
      mothers_maiden_name   VARCHAR(150),
      pan_number            VARCHAR(20),
      aadhaar               VARCHAR(255),

      curr_address          TEXT,
      curr_city             VARCHAR(100),
      curr_state            VARCHAR(100),
      curr_pincode          VARCHAR(20),
      curr_occupancy        VARCHAR(50),
      curr_vintage          VARCHAR(50),
      curr_contact          VARCHAR(30),

      perm_address          TEXT,
      perm_city             VARCHAR(100),
      perm_state            VARCHAR(100),
      perm_pincode          VARCHAR(20),
      perm_occupancy        VARCHAR(50),
      perm_vintage          VARCHAR(50),
      perm_distance         VARCHAR(50),
      perm_email            VARCHAR(150),
      perm_contact          VARCHAR(30),

      employer_name         VARCHAR(150),
      office_address        TEXT,
      office_city           VARCHAR(100),
      office_state          VARCHAR(100),
      designation           VARCHAR(100),
      emp_vintage           VARCHAR(50),
      emp_distance          VARCHAR(50),
      emp_email             VARCHAR(150),
      emp_contact           VARCHAR(30),

      business_name         VARCHAR(150),
      business_type         VARCHAR(100),
      business_address      TEXT,
      business_city         VARCHAR(100),
      business_state        VARCHAR(100),
      business_vintage      VARCHAR(50),
      gst_number            VARCHAR(20),
      business_contact      VARCHAR(30),

      /* Master Form Additions */
      branch                 VARCHAR(100),
      rm_name                VARCHAR(150),
      loan_purpose           VARCHAR(200),
      requested_amount       DECIMAL(15,2),
      tenure_months          INT,
      passport_no            VARCHAR(50),
      voter_id               VARCHAR(50),
      driving_licence        VARCHAR(50),
      has_coborrower         TINYINT(1) DEFAULT 0,
      coborrower_json        LONGTEXT,
      industry               VARCHAR(150),
      experience_years       VARCHAR(50),
      annual_income          DECIMAL(15,2),
      gross_income           DECIMAL(15,2),
      net_income             DECIMAL(15,2),
      incentive              DECIMAL(15,2),
      other_income           DECIMAL(15,2),
      rental_income          DECIMAL(15,2),
      agri_income            DECIMAL(15,2),
      existing_emi           DECIMAL(15,2),
      monthly_obligations    DECIMAL(15,2),
      bank_accounts_json     LONGTEXT,
      existing_loans_json    LONGTEXT,
      property_details_json  LONGTEXT,
      business_details_json  LONGTEXT,
      references_json        LONGTEXT,
      documents_checklist_json LONGTEXT,
      income_details_json    LONGTEXT,
      salary_date            VARCHAR(30)
    )
  `);

  try {
    await pool.execute('ALTER TABLE applications ADD COLUMN loan_sub_category VARCHAR(150)');
  } catch (e) { /* Column exists */ }

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS loan_tracking (
      id                INT AUTO_INCREMENT PRIMARY KEY,
      application_id    INT UNIQUE,
      month             VARCHAR(20),
      entity            VARCHAR(150),
      connector         VARCHAR(150),
      applicant         VARCHAR(150),
      business_employer VARCHAR(150),
      category          VARCHAR(50),
      mobile_no         VARCHAR(20),
      email_id          VARCHAR(150),
      bank_nbfc         VARCHAR(150),
      sm_name           VARCHAR(150),
      product           VARCHAR(150),
      fresh_bt_topup    VARCHAR(50),
      credit_program    VARCHAR(150),
      login_date        VARCHAR(20),
      applied_amount    DECIMAL(15,2),
      decision_date     VARCHAR(20),
      decision          VARCHAR(50),
      sanctioned_amount DECIMAL(15,2),
      disb_date         VARCHAR(20),
      disb_amount       DECIMAL(15,2),
      ll                DECIMAL(15,2),
      gx                DECIMAL(15,2),
      pf                DECIMAL(15,2),
      roi               DECIMAL(8,4),
      emi               DECIMAL(15,2),
      tenure            INT,
      dd_rtgs_amount    DECIMAL(15,2),
      dd_rtgs_date      VARCHAR(20),
      deviation         TEXT,
      app_id            VARCHAR(100),
      noi               DECIMAL(15,2),
      remark            TEXT,
      updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE
    )
  `);

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS dm_records (
      id              INT AUTO_INCREMENT PRIMARY KEY,
      month           VARCHAR(50),
      entity          VARCHAR(150),
      connector       VARCHAR(150),
      applicant       VARCHAR(150),
      employer        VARCHAR(150),
      category        VARCHAR(100),
      bank            VARCHAR(150),
      rm_name         VARCHAR(150),
      product         VARCHAR(150),
      program         VARCHAR(150),
      credit_program  VARCHAR(150),
      login_date      VARCHAR(20),
      applied_amount  VARCHAR(50),
      decision_date   VARCHAR(20),
      decision        VARCHAR(100),
      sanction_amount VARCHAR(50),
      disb_date       VARCHAR(20),
      disb_amount     VARCHAR(50),
      li              VARCHAR(50),
      gi              VARCHAR(50),
      pf              VARCHAR(50),
      roi             VARCHAR(50),
      emi             VARCHAR(50),
      tenure          VARCHAR(50),
      pdc_amount      VARCHAR(50),
      pdc_date        VARCHAR(20),
      queries         TEXT,
      app_id          VARCHAR(100),
      noi_date        VARCHAR(20),
      remark          TEXT,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id         INT AUTO_INCREMENT PRIMARY KEY,
      admin_user VARCHAR(100),
      action     VARCHAR(100),
      detail     TEXT,
      ip_address VARCHAR(50),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS financial_datasheets (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      title          VARCHAR(255),
      application_id VARCHAR(100),
      datasheet_json LONGTEXT,
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key   VARCHAR(100) PRIMARY KEY,
      setting_val   TEXT,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await pool.execute(`
    CREATE TABLE IF NOT EXISTS admins (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      username       VARCHAR(100) UNIQUE NOT NULL,
      password_hash  VARCHAR(255) NOT NULL,
      display_name   VARCHAR(100),
      role           VARCHAR(50) DEFAULT 'Admin',
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  if (!pool) return;

  // Step 4: seed default SuperAdmin
  const [rows] = await pool.execute('SELECT COUNT(*) AS cnt FROM admins');
  if (rows[0].cnt === 0) {
    const hash = await bcrypt.hash('admin123', 12);
    await pool.execute(
      'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
      ['admin', hash, 'Super Admin', 'SuperAdmin']
    );
    console.log('✅ Seeded default admin — username: admin | password: admin123');
  } else {
    // Always ensure admin password is correct
    const [admins] = await pool.execute('SELECT * FROM admins WHERE username = ?', ['admin']);
    if (admins.length === 0) {
      const hash = await bcrypt.hash('admin123', 12);
      await pool.execute(
        'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
        ['admin', hash, 'Super Admin', 'SuperAdmin']
      );
      console.log('✅ Created admin — username: admin | password: admin123');
    }
  }


  // Single-query INFORMATION_SCHEMA check so ALTER TABLE only runs for missing columns
  try {
    const [existingCols] = await pool.execute(
      `SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('applications', 'admins', 'users', 'bank_products')`,
      [DB]
    );
    const colSet = new Set(existingCols.map(c => `${c.TABLE_NAME}.${c.COLUMN_NAME.toLowerCase()}`));
    const requiredCols = [
      ['applications', 'loan_category', 'VARCHAR(100)'],
      ['applications', 'deal_type', 'VARCHAR(50)'],
      ['applications', 'cibil_score', 'INT'],
      ['applications', 'credit_program', 'VARCHAR(100)'],
      ['applications', 'residency_status', "VARCHAR(30) DEFAULT 'Indian'"],
      ['bank_products', 'rate_type', "VARCHAR(40) DEFAULT 'Repo-linked (EBLR)'"],
      ['bank_products', 'foreclosure_pct', 'DECIMAL(5,2) DEFAULT 0.00'],
      ['bank_products', 'stamp_legal_pct', 'DECIMAL(5,2) DEFAULT 0.65'],
      ['bank_products', 'expected_tat_days', 'INT DEFAULT 7'],
      ['bank_products', 'eligible_profiles', "VARCHAR(150) DEFAULT 'Salaried,Business / Self-Employed,NRI'"],
      ['applications', 'branch', 'VARCHAR(100)'],
      ['applications', 'rm_name', 'VARCHAR(150)'],
      ['applications', 'loan_purpose', 'VARCHAR(200)'],
      ['applications', 'requested_amount', 'DECIMAL(15,2)'],
      ['applications', 'tenure_months', 'INT'],
      ['applications', 'passport_no', 'VARCHAR(50)'],
      ['applications', 'voter_id', 'VARCHAR(50)'],
      ['applications', 'driving_licence', 'VARCHAR(50)'],
      ['applications', 'has_coborrower', 'TINYINT(1) DEFAULT 0'],
      ['applications', 'coborrower_json', 'LONGTEXT'],
      ['applications', 'industry', 'VARCHAR(150)'],
      ['applications', 'experience_years', 'VARCHAR(50)'],
      ['applications', 'annual_income', 'DECIMAL(15,2)'],
      ['applications', 'gross_income', 'DECIMAL(15,2)'],
      ['applications', 'net_income', 'DECIMAL(15,2)'],
      ['applications', 'other_income', 'DECIMAL(15,2)'],
      ['applications', 'rental_income', 'DECIMAL(15,2)'],
      ['applications', 'agri_income', 'DECIMAL(15,2)'],
      ['applications', 'existing_emi', 'DECIMAL(15,2)'],
      ['applications', 'monthly_obligations', 'DECIMAL(15,2)'],
      ['applications', 'bank_accounts_json', 'LONGTEXT'],
      ['applications', 'existing_loans_json', 'LONGTEXT'],
      ['applications', 'property_details_json', 'LONGTEXT'],
      ['applications', 'business_details_json', 'LONGTEXT'],
      ['applications', 'references_json', 'LONGTEXT'],
      ['applications', 'documents_checklist_json', 'LONGTEXT'],
      ['applications', 'income_details_json', 'LONGTEXT'],
      ['applications', 'salary_date', 'VARCHAR(30)'],
      ['applications', 'connector', 'VARCHAR(150)'],
      ['applications', 'app_date', 'VARCHAR(50)'],
      ['applications', 'office_city', 'VARCHAR(100)'],
      ['applications', 'office_state', 'VARCHAR(100)'],
      ['applications', 'business_city', 'VARCHAR(100)'],
      ['applications', 'business_state', 'VARCHAR(100)'],
      ['applications', 'incentive', 'DECIMAL(15,2)'],
      ['admins', 'display_name', 'VARCHAR(100)'],
      ['admins', 'role', "VARCHAR(50) DEFAULT 'Admin'"],
      ['admins', 'created_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP'],
      ['admins', 'security_question', 'VARCHAR(255)'],
      ['admins', 'security_answer_hash', 'VARCHAR(255)'],
      ['users', 'security_question', 'VARCHAR(255)'],
      ['users', 'security_answer_hash', 'VARCHAR(255)'],
    ];
    for (const [tbl, col, def] of requiredCols) {
      if (!colSet.has(`${tbl}.${col}`)) {
        try { await pool.execute(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${def}`); }
        catch (e) { if (e.errno !== 1060) console.warn('Migration warning:', e.message); }
      }
    }
    // Ensure lookup indexes exist on high-frequency join/filter/sort columns
    const [existingIdx] = await pool.execute(
      `SELECT DISTINCT TABLE_NAME, INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('applications', 'dm_records', 'loan_tracking', 'financial_datasheets', 'audit_log')`,
      [DB]
    );
    const idxSet = new Set(existingIdx.map(i => `${i.TABLE_NAME}.${i.INDEX_NAME}`));
    const indexDefs = [
      ['applications', 'idx_apps_created_at', 'CREATE INDEX idx_apps_created_at ON applications(created_at)'],
      ['applications', 'idx_apps_status', 'CREATE INDEX idx_apps_status ON applications(status)'],
      ['applications', 'idx_apps_pan', 'CREATE INDEX idx_apps_pan ON applications(pan_number)'],
      ['dm_records', 'idx_dm_app_id', 'CREATE INDEX idx_dm_app_id ON dm_records(app_id)'],
      ['dm_records', 'idx_dm_created_at', 'CREATE INDEX idx_dm_created_at ON dm_records(created_at)'],
      ['loan_tracking', 'idx_lt_app_id', 'CREATE INDEX idx_lt_app_id ON loan_tracking(app_id)'],
      ['financial_datasheets', 'idx_fd_app_id', 'CREATE INDEX idx_fd_app_id ON financial_datasheets(application_id)'],
      ['audit_log', 'idx_audit_created_at', 'CREATE INDEX idx_audit_created_at ON audit_log(created_at)'],
    ];
    for (const [tbl, idxName, sql] of indexDefs) {
      if (!idxSet.has(`${tbl}.${idxName}`)) {
        try { await pool.execute(sql); } catch (_) { }
      }
    }
  } catch (migErr) {
    console.warn('Schema check warning:', migErr.message);
  }

  console.log(`✅ Database "${DB}" ready — all tables OK`);

  // Demo data seeding removed to allow completely clean database state
}

// ─── Middleware ───────────────────────────────────────────────────────────────
const LIVE_WEB_ROOT = (() => {
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, '../../..'),
    __dirname
  ];
  for (const dir of candidates) {
    try {
      if (dir && !dir.includes('app.asar') && fs.existsSync(path.join(dir, 'skyfinserv-app.html'))) {
        return dir;
      }
    } catch (_) {}
  }
  return __dirname;
})();

app.use(express.json({ limit: '35mb' }));
app.use('/lib', express.static(path.join(__dirname, 'lib'), { maxAge: '7d', immutable: true }));
app.use('/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '7d' }));
// SECURITY: serve ONLY an explicit allowlist of public files — never the whole project folder
// (that would expose app_settings.json DB credentials, server.js source, package files, etc.)
const PUBLIC_STATIC_FILES = new Set([
  'skyfinserv-app.html'
]);
app.get('/:publicFile', (req, res, next) => {
  const name = req.params.publicFile;
  if (!PUBLIC_STATIC_FILES.has(name)) return next();
  for (const dir of [LIVE_WEB_ROOT, __dirname]) {
    const full = path.join(dir, name);
    try { if (fs.existsSync(full)) return res.sendFile(full); } catch (_) {}
  }
  next();
});

// ─── Hybrid NoSQL Folder Helpers (Per-Record Atomic JSON in user-selected local folder) ─
function nosqlDocToClientApp(doc) {
  if (!doc) return null;
  const out = { ...doc };
  if (out._aadhaarEnc) {
    out.aadhaar = decrypt(out._aadhaarEnc);
    delete out._aadhaarEnc;
  }
  return out;
}

function initNoSqlStoreOnBoot() {
  try {
    const fileSettings = getLocalSettingsFromFile();
    const ptr = nosqlStore.loadPointerConfig();
    const chosen = ptr.nosqlFolder || fileSettings.nosqlFolder || fileSettings.exportFolder || process.env.DATA_EXPORT_DIR || path.join(__dirname, 'data');
    const info = nosqlStore.init(chosen);
    if (info) {
      console.log(`🗄️  Local NoSQL Store active: ${info.dbDir}`);
    }
    return info;
  } catch (err) {
    console.warn('[NoSQL] Boot init warning:', err.message);
    return null;
  }
}

async function syncMysqlToNoSql() {
  if (!pool || !nosqlStore.isReady()) return nosqlStore.getStatus(Boolean(pool));
  try {
    const [[appRows], [trRows], [dmRows], [dsRows], [bpRows], [userRows], [auditRows], [setRows]] = await Promise.all([
      pool.execute('SELECT * FROM applications ORDER BY created_at DESC'),
      pool.execute('SELECT * FROM loan_tracking').catch(() => [[]]),
      pool.execute('SELECT * FROM dm_records ORDER BY created_at DESC').catch(() => [[]]),
      pool.execute('SELECT * FROM financial_datasheets ORDER BY updated_at DESC').catch(() => [[]]),
      pool.execute(`
        SELECT bp.*, b.bank_name, b.bank_code, b.bank_type,
               lt.full_name AS loan_type_name, lt.short_code AS loan_type_code,
               pc.category_name
        FROM bank_products bp
        LEFT JOIN banks b ON bp.bank_id = b.id
        LEFT JOIN loan_types_master lt ON bp.loan_type_id = lt.id
        LEFT JOIN product_categories pc ON bp.product_category_id = pc.id
        WHERE bp.is_active = 1
        ORDER BY bp.min_roi ASC, b.bank_name ASC
      `).catch(() => [[]]),
      pool.execute('SELECT id, user_id, password_hash, display_name, application_no, is_permitted, created_at, approved_at, security_question, security_answer_hash FROM users ORDER BY created_at DESC').catch(() => [[]]),
      pool.execute('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 500').catch(() => [[]]),
      pool.execute('SELECT setting_key, setting_val FROM app_settings').catch(() => [[]])
    ]);

    const trMap = new Map();
    for (const t of trRows) {
      trMap.set(String(t.application_id), {
        month: t.month, entity: t.entity, connector: t.connector, applicant: t.applicant,
        businessEmployer: t.business_employer, category: t.category, mobileNo: t.mobile_no,
        emailId: t.email_id, bankNbfc: t.bank_nbfc, smName: t.sm_name, product: t.product,
        freshBtTopup: t.fresh_bt_topup, creditProgram: t.credit_program, loginDate: t.login_date,
        appliedAmount: t.applied_amount, decisionDate: t.decision_date, decision: t.decision,
        sanctionedAmount: t.sanctioned_amount, disbDate: t.disb_date, disbAmount: t.disb_amount,
        ll: t.ll, gx: t.gx, pf: t.pf, roi: t.roi, emi: t.emi, tenure: t.tenure,
        ddRtgsAmount: t.dd_rtgs_amount, ddRtgsDate: t.dd_rtgs_date, deviation: t.deviation,
        appId: t.app_id, noi: t.noi, remark: t.remark
      });
    }

    const applications = appRows.map(r => {
      const appObj = rowToApp(r);
      appObj.tracking = trMap.get(String(r.id)) || null;
      return { app: appObj, encryptedAadhaar: r.aadhaar || '' };
    });

    const dmRecords = dmRows.map(rowToDmRecord);
    const datasheets = dsRows.map(r => ({
      id: r.id,
      title: r.title,
      applicationId: r.application_id,
      datasheet: r.datasheet_json ? safeJsonParse(r.datasheet_json, {}) : {},
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
    const settingsObj = {};
    for (const r of setRows) {
      if (r.setting_val !== undefined && r.setting_val !== null) {
        try { settingsObj[r.setting_key] = JSON.parse(r.setting_val); } catch { settingsObj[r.setting_key] = r.setting_val; }
      }
    }

    nosqlStore.mirrorFullSnapshot({
      applications,
      dmRecords,
      datasheets,
      bankProducts: bpRows,
      users: userRows,
      auditLogs: auditRows,
      settings: settingsObj
    });
    console.log(`[NoSQL] Mirrored ${applications.length} apps, ${dmRecords.length} DM rows, ${datasheets.length} CAM sheets, ${bpRows.length} bank policies -> ${nosqlStore.getDbDir()}`);
  } catch (err) {
    console.warn('[NoSQL] Mirror sync warning:', err.message);
  }
  return nosqlStore.getStatus(Boolean(pool));
}

// ─── Helper: write audit log ──────────────────────────────────────────────────
async function writeAudit(action, detail, ip, adminUser) {
  try {
    if (pool) {
      await pool.execute(
        'INSERT INTO audit_log (admin_user, action, detail, ip_address) VALUES (?, ?, ?, ?)',
        [adminUser || 'system', action, detail || '', ip || '']
      );
    }
  } catch (e) {
    console.error('Audit log error:', e.message);
  }
  try {
    nosqlStore.appendAudit({ admin_user: adminUser || 'system', action, detail: detail || '', ip_address: ip || '' });
  } catch (_) {}
}

// ─── Safe JSON Parser & Row → JS object mapper ───────────────────────────────
function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
}

function rowToApp(r) {
  const parsedCob = safeJsonParse(r.coborrower_json, null);
  return {
    id: String(r.id),
    appNo: r.app_no,
    status: r.status,
    createdAt: Number(r.created_at),
    applicantRole: r.applicant_role,
    applicantType: r.applicant_type,
    loanCategory: r.loan_category || '',
    loanProducts: safeJsonParse(r.loan_products, []),
    loanSubCategory: r.loan_sub_category || '',
    dealType: r.deal_type || '',
    cibilScore: r.cibil_score !== null && r.cibil_score !== undefined ? Number(r.cibil_score) : '',
    creditProgram: r.credit_program || '',
    assignedProduct: r.assigned_product,
    firstName: r.first_name,
    middleName: r.middle_name,
    lastName: r.last_name,
    gender: r.gender,
    maritalStatus: r.marital_status,
    education: r.education,
    residencyStatus: r.residency_status || 'Indian',
    dob: r.dob,
    fatherName: r.father_name,
    mothersMaidenName: r.mothers_maiden_name,
    panNumber: r.pan_number,
    aadhaar: decrypt(r.aadhaar),
    currAddress: r.curr_address,
    currCity: r.curr_city,
    currState: r.curr_state,
    currPincode: r.curr_pincode,
    currOccupancy: r.curr_occupancy,
    currVintage: r.curr_vintage,
    currContact: r.curr_contact,
    permAddress: r.perm_address,
    permCity: r.perm_city,
    permState: r.perm_state,
    permPincode: r.perm_pincode,
    permOccupancy: r.perm_occupancy,
    permVintage: r.perm_vintage,
    permDistance: r.perm_distance,
    permEmail: r.perm_email,
    permContact: r.perm_contact,
    employerName: r.employer_name,
    officeAddress: r.office_address,
    officeCity: r.office_city || '',
    officeState: r.office_state || '',
    designation: r.designation,
    empVintage: r.emp_vintage,
    empDistance: r.emp_distance,
    empEmail: r.emp_email,
    empContact: r.emp_contact,
    businessName: r.business_name,
    businessType: r.business_type,
    businessAddress: r.business_address,
    businessCity: r.business_city || '',
    businessState: r.business_state || '',
    businessVintage: r.business_vintage,
    gstNumber: r.gst_number,
    businessContact: r.business_contact,

    /* Master Form mapped fields */
    connector: r.connector || '',
    appDate: r.app_date || (r.created_at ? new Date(Number(r.created_at)).toISOString().split('T')[0] : ''),
    branch: r.branch || '',
    rmName: r.rm_name || '',
    loanPurpose: r.loan_purpose || '',
    requestedAmount: r.requested_amount !== null ? Number(r.requested_amount) : null,
    tenureMonths: r.tenure_months !== null ? Number(r.tenure_months) : null,
    passportNo: r.passport_no || '',
    voterId: r.voter_id || '',
    drivingLicence: r.driving_licence || '',
    hasCoborrower: Boolean(r.has_coborrower),
    coborrower: parsedCob,
    coborrowers: parsedCob ? (Array.isArray(parsedCob) ? parsedCob : [parsedCob]) : [],
    industry: r.industry || '',
    experienceYears: r.experience_years || '',
    annualIncome: r.annual_income !== null ? Number(r.annual_income) : null,
    grossIncome: r.gross_income !== null ? Number(r.gross_income) : null,
    netIncome: r.net_income !== null ? Number(r.net_income) : null,
    incentive: r.incentive !== null && r.incentive !== undefined ? Number(r.incentive) : null,
    otherIncome: r.other_income !== null ? Number(r.other_income) : null,
    rentalIncome: r.rental_income !== null ? Number(r.rental_income) : null,
    agriIncome: r.agri_income !== null ? Number(r.agri_income) : null,
    existingEmi: r.existing_emi !== null ? Number(r.existing_emi) : null,
    monthlyObligations: r.monthly_obligations !== null ? Number(r.monthly_obligations) : null,
    bankAccounts: safeJsonParse(r.bank_accounts_json, []),
    existingLoans: safeJsonParse(r.existing_loans_json, []),
    propertyDetails: safeJsonParse(r.property_details_json, null),
    businessDetails: safeJsonParse(r.business_details_json, null),
    references: safeJsonParse(r.references_json, []),
    documentsChecklist: safeJsonParse(r.documents_checklist_json, {}),
    incomeDetails: safeJsonParse(r.income_details_json, []),
    salaryDate: r.salary_date || '',

    tracking: null, // loaded separately
  };
}

// ═══════════════════════════════════════════════════════════════════
//  PUBLIC ROUTES
// ═══════════════════════════════════════════════════════════

// POST /api/applications — submit a new loan application
app.post('/api/applications', async (req, res) => {
  try {
    const d = req.body || {};
    const appNo = (d.appNo && String(d.appNo).trim()) ? String(d.appNo).trim() : '';
    if (!appNo) {
      return res.status(400).json({ error: 'Application number is required and must be entered manually.' });
    }
    const now = Date.now();
    const aadhaarEncrypted = encrypt(d.aadhaar || '');

    if (!pool) {
      const savedDoc = nosqlStore.saveApplication({ ...d, appNo, status: d.status || 'Submitted', createdAt: now }, aadhaarEncrypted);
      const clientApp = nosqlDocToClientApp(savedDoc);
      try {
        const dmRec = {
          id: Date.now(),
          month: new Date().toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }),
          entity: 'SkyFinserv',
          connector: d.connector || '',
          applicant: [d.firstName, d.lastName].filter(Boolean).join(' ') || d.businessName || 'Applicant',
          employer: d.employerName || d.businessName || '',
          category: d.applicantType || 'Salaried',
          bank: d.branch || '',
          rmName: d.rmName || '',
          product: Array.isArray(d.loanProducts) ? d.loanProducts.join(', ') : (d.loanProducts || ''),
          program: d.loanSubCategory || '',
          creditProgram: d.creditProgram || '',
          loginDate: d.appDate || new Date().toISOString().split('T')[0],
          appliedAmount: d.requestedAmount ? String(d.requestedAmount) : '',
          decision: 'Pending',
          tenure: d.tenureMonths ? String(d.tenureMonths) : '',
          appId: appNo
        };
        nosqlStore.saveDmRecord(dmRec);
      } catch (_) {}
      try { await autoArchiveApplicationToFolder(clientApp); } catch (_) {}
      return res.status(201).json(clientApp);
    }

    await pool.execute(
      `INSERT INTO applications (
        app_no, status, created_at,
        applicant_role, applicant_type, loan_category, loan_products, loan_sub_category, deal_type, cibil_score, credit_program, assigned_product,
        first_name, middle_name, last_name, gender, marital_status,
        education, residency_status, dob, father_name, mothers_maiden_name, pan_number, aadhaar,
        curr_address, curr_city, curr_state, curr_pincode, curr_occupancy, curr_vintage, curr_contact,
        perm_address, perm_city, perm_state, perm_pincode, perm_occupancy, perm_vintage,
        perm_distance, perm_email, perm_contact,
        employer_name, office_address, office_city, office_state, designation, emp_vintage, emp_distance, emp_email, emp_contact,
        business_name, business_type, business_address, business_city, business_state, business_vintage, gst_number, business_contact,
        branch, rm_name, connector, app_date, loan_purpose, requested_amount, tenure_months,
        passport_no, voter_id, driving_licence, has_coborrower, coborrower_json,
        industry, experience_years, annual_income, gross_income, net_income, incentive,
        other_income, rental_income, agri_income, existing_emi, monthly_obligations,
        bank_accounts_json, existing_loans_json, property_details_json, business_details_json,
        references_json, documents_checklist_json, income_details_json, salary_date
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE
        status = VALUES(status),
        applicant_role = VALUES(applicant_role),
        applicant_type = VALUES(applicant_type),
        loan_category = VALUES(loan_category),
        loan_products = VALUES(loan_products),
        loan_sub_category = VALUES(loan_sub_category),
        deal_type = VALUES(deal_type),
        cibil_score = VALUES(cibil_score),
        credit_program = VALUES(credit_program),
        assigned_product = VALUES(assigned_product),
        first_name = VALUES(first_name),
        middle_name = VALUES(middle_name),
        last_name = VALUES(last_name),
        gender = VALUES(gender),
        marital_status = VALUES(marital_status),
        education = VALUES(education),
        residency_status = VALUES(residency_status),
        dob = VALUES(dob),
        father_name = VALUES(father_name),
        mothers_maiden_name = VALUES(mothers_maiden_name),
        pan_number = VALUES(pan_number),
        aadhaar = VALUES(aadhaar),
        curr_address = VALUES(curr_address),
        curr_city = VALUES(curr_city),
        curr_state = VALUES(curr_state),
        curr_pincode = VALUES(curr_pincode),
        curr_occupancy = VALUES(curr_occupancy),
        curr_vintage = VALUES(curr_vintage),
        curr_contact = VALUES(curr_contact),
        perm_address = VALUES(perm_address),
        perm_city = VALUES(perm_city),
        perm_state = VALUES(perm_state),
        perm_pincode = VALUES(perm_pincode),
        perm_occupancy = VALUES(perm_occupancy),
        perm_vintage = VALUES(perm_vintage),
        perm_distance = VALUES(perm_distance),
        perm_email = VALUES(perm_email),
        perm_contact = VALUES(perm_contact),
        employer_name = VALUES(employer_name),
        office_address = VALUES(office_address),
        office_city = VALUES(office_city),
        office_state = VALUES(office_state),
        designation = VALUES(designation),
        emp_vintage = VALUES(emp_vintage),
        emp_distance = VALUES(emp_distance),
        emp_email = VALUES(emp_email),
        emp_contact = VALUES(emp_contact),
        business_name = VALUES(business_name),
        business_type = VALUES(business_type),
        business_address = VALUES(business_address),
        business_city = VALUES(business_city),
        business_state = VALUES(business_state),
        business_vintage = VALUES(business_vintage),
        gst_number = VALUES(gst_number),
        business_contact = VALUES(business_contact),
        branch = VALUES(branch),
        rm_name = VALUES(rm_name),
        connector = VALUES(connector),
        app_date = VALUES(app_date),
        loan_purpose = VALUES(loan_purpose),
        requested_amount = VALUES(requested_amount),
        tenure_months = VALUES(tenure_months),
        passport_no = VALUES(passport_no),
        voter_id = VALUES(voter_id),
        driving_licence = VALUES(driving_licence),
        has_coborrower = VALUES(has_coborrower),
        coborrower_json = VALUES(coborrower_json),
        industry = VALUES(industry),
        experience_years = VALUES(experience_years),
        annual_income = VALUES(annual_income),
        gross_income = VALUES(gross_income),
        net_income = VALUES(net_income),
        incentive = VALUES(incentive),
        other_income = VALUES(other_income),
        rental_income = VALUES(rental_income),
        agri_income = VALUES(agri_income),
        existing_emi = VALUES(existing_emi),
        monthly_obligations = VALUES(monthly_obligations),
        bank_accounts_json = VALUES(bank_accounts_json),
        existing_loans_json = VALUES(existing_loans_json),
        property_details_json = VALUES(property_details_json),
        business_details_json = VALUES(business_details_json),
        references_json = VALUES(references_json),
        documents_checklist_json = VALUES(documents_checklist_json),
        income_details_json = VALUES(income_details_json),
        salary_date = VALUES(salary_date)`,
      [
        appNo,
        d.status || 'Submitted',
        now,
        d.applicantRole || '',
        d.applicantType || '',
        d.loanCategory || '',
        JSON.stringify(d.loanProducts || []),
        d.loanSubCategory || '',
        d.dealType || '',
        cleanNum(d.cibilScore),
        d.creditProgram || '',
        d.assignedProduct || '',
        d.firstName || '',
        d.middleName || '',
        d.lastName || '',
        d.gender || '',
        d.maritalStatus || '',
        d.education || '',
        d.residencyStatus || 'Indian',
        d.dob || '',
        d.fatherName || '',
        d.mothersMaidenName || '',
        (d.panNumber || '').toUpperCase(),
        aadhaarEncrypted,
        d.currAddress || '',
        d.currCity || '',
        d.currState || '',
        d.currPincode || '',
        d.currOccupancy || '',
        d.currVintage || '',
        d.currContact || '',
        d.permAddress || '',
        d.permCity || '',
        d.permState || '',
        d.permPincode || '',
        d.permOccupancy || '',
        d.permVintage || '',
        d.permDistance || '',
        d.permEmail || '',
        d.permContact || '',
        d.employerName || '',
        d.officeAddress || '',
        d.officeCity || '',
        d.officeState || '',
        d.designation || '',
        d.empVintage || '',
        d.empDistance || '',
        d.empEmail || '',
        d.empContact || '',
        d.businessName || '',
        d.businessType || '',
        d.businessAddress || '',
        d.businessCity || '',
        d.businessState || '',
        d.businessVintage || '',
        d.gstNumber || '',
        d.businessContact || '',
        d.branch || '',
        d.rmName || '',
        d.connector || '',
        d.appDate || '',
        d.loanPurpose || '',
        cleanNum(d.requestedAmount),
        cleanNum(d.tenureMonths),
        d.passportNo || '',
        d.voterId || '',
        d.drivingLicence || '',
        d.hasCoborrower ? 1 : 0,
        (d.coborrower || d.coborrowers) ? JSON.stringify(d.coborrower || d.coborrowers) : null,
        d.industry || '',
        d.experienceYears || '',
        cleanNum(d.annualIncome),
        cleanNum(d.grossIncome),
        cleanNum(d.netIncome),
        cleanNum(d.incentive),
        cleanNum(d.otherIncome),
        cleanNum(d.rentalIncome),
        cleanNum(d.agriIncome),
        cleanNum(d.existingEmi),
        cleanNum(d.monthlyObligations),
        d.bankAccounts ? JSON.stringify(d.bankAccounts) : null,
        d.existingLoans ? JSON.stringify(d.existingLoans) : null,
        d.propertyDetails ? JSON.stringify(d.propertyDetails) : null,
        d.businessDetails ? JSON.stringify(d.businessDetails) : null,
        d.references ? JSON.stringify(d.references) : null,
        d.documentsChecklist ? JSON.stringify(d.documentsChecklist) : null,
        d.incomeDetails ? JSON.stringify(d.incomeDetails) : null,
        d.salaryDate || '',
      ]
    );

    const [inserted] = await pool.execute('SELECT * FROM applications WHERE app_no = ?', [appNo]);
    const appRow = inserted[0];

    // Auto-create or update corresponding mapped dm_records row
    try {
      const payload = appRowToDmPayload(appRow, {});
      const [existingDm] = await pool.execute('SELECT id FROM dm_records WHERE app_id = ? LIMIT 1', [appNo]);
      if (existingDm && existingDm.length > 0) {
        await pool.execute(
          `UPDATE dm_records SET
            applicant = ?, employer = ?, category = ?, bank = ?, rm_name = ?,
            product = ?, connector = ?, applied_amount = ?, tenure = ?
          WHERE id = ?`,
          [
            payload.applicant, payload.employer, payload.category, payload.bank, payload.rmName,
            payload.product, payload.connector, payload.appliedAmount, payload.tenure,
            existingDm[0].id
          ].map(v => (v !== undefined && v !== null) ? v : null)
        );
      } else {
        await pool.execute(
          `INSERT INTO dm_records (
            month, entity, connector, applicant, employer, category,
            bank, rm_name, product, program, credit_program, login_date,
            applied_amount, decision_date, decision, sanction_amount,
            disb_date, disb_amount, li, gi, pf, roi, emi, tenure,
            pdc_amount, pdc_date, queries, app_id, noi_date, remark
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            payload.month, payload.entity, payload.connector, payload.applicant, payload.employer, payload.category,
            payload.bank, payload.rmName, payload.product, payload.program, payload.creditProgram, payload.loginDate,
            payload.appliedAmount, payload.decisionDate, payload.decision, payload.sanctionAmount,
            payload.disbDate, payload.disbAmount, payload.li, payload.gi, payload.pf, payload.roi, payload.emi, payload.tenure,
            payload.pdcAmount, payload.pdcDate, payload.queries, payload.appId, payload.noiDate, payload.remark
          ].map(v => (v !== undefined && v !== null) ? v : null)
        );
      }
    } catch (dmErr) {
      console.warn('Auto-sync dm_records warn:', dmErr.message);
    }

    const savedAppObj = rowToApp(appRow);
    try {
      nosqlStore.saveApplication(savedAppObj, appRow.aadhaar || aadhaarEncrypted);
      const [dmCur] = await pool.execute('SELECT * FROM dm_records WHERE app_id = ? LIMIT 1', [appNo]);
      if (dmCur && dmCur.length) nosqlStore.saveDmRecord(rowToDmRecord(dmCur[0]));
    } catch (_) {}

    try {
      await autoArchiveApplicationToFolder(savedAppObj);
    } catch { }

    res.status(201).json(savedAppObj);
  } catch (e) {
    console.error('POST /api/applications error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
//  ADMIN AUTH ROUTES
// ═══════════════════════════════════════════════════════════

// POST /api/login
app.post('/api/login', async (req, res) => {
  const { loginType, userId, username, password, securityPin } = req.body;
  const identifier = String(userId || username || '').trim();

  if (!identifier || !password) {
    return res.status(400).json({ error: 'User ID and password are required.' });
  }

  let mode = loginType === 'admin' ? 'Admin' : 'User';
  if (identifier.toLowerCase() === 'admin') {
    mode = 'Admin';
  }

  try {
    if (!pool) {
      // Standalone / Offline Mode (MySQL bypassed)
      if (mode === 'Admin' || identifier.toLowerCase() === 'admin') {
        if (password.length >= 6) {
          return res.json({
            ok: true,
            loginType: 'admin',
            userId: identifier,
            username: identifier,
            displayName: 'Admin ' + identifier.toUpperCase(),
            role: 'SuperAdmin',
            token: 'standalone-token-' + Date.now()
          });
        }
        return res.status(401).json({ error: 'Invalid admin credentials. Password must be at least 6 characters.' });
      }

      // Check registered users in memory
      const memUser = memoryUsers.find(u => u.user_id.toLowerCase() === identifier.toLowerCase());
      if (memUser) {
        if (memUser.is_permitted === 0) {
          return res.status(403).json({ error: 'Access Denied: Your User ID is pending Admin approval. Please contact Administrator.' });
        }
        if (password.length >= 6) {
          return res.json({
            ok: true,
            loginType: 'user',
            userId: memUser.user_id,
            username: memUser.user_id,
            displayName: memUser.display_name || memUser.user_id,
            role: 'StandardUser',
            token: 'standalone-token-' + Date.now()
          });
        }
        return res.status(401).json({ error: 'Invalid password. Must be at least 6 characters.' });
      }

      // Fallback for registered application number authentication
      if (password.length >= 6) {
        return res.json({
          ok: true,
          loginType: 'user',
          userId: identifier,
          username: identifier,
          displayName: 'User ' + identifier.toUpperCase(),
          role: 'StandardUser',
          token: 'standalone-token-' + Date.now()
        });
      }
      return res.status(401).json({ error: 'Invalid credentials. Password must be at least 6 characters.' });
    }

    if (mode === 'Admin') {
      const [rows] = await pool.execute('SELECT * FROM admins WHERE LOWER(username) = LOWER(?)', [identifier]);
      if (rows.length > 0) {
        const admin = rows[0];
        let ok = await bcrypt.compare(password, admin.password_hash);
        // Master auto-sync for default admin credentials if password hash in DB became stale or changed
        if (!ok && identifier.toLowerCase() === 'admin' && password === 'admin123') {
          const syncedHash = await bcrypt.hash('admin123', 12);
          await pool.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [syncedHash, admin.id]);
          ok = true;
        }
        if (!ok) {
          await writeAudit('ADMIN_LOGIN_FAILED', `Failed admin login attempt for ${identifier}`, req.ip, identifier);
          return res.status(401).json({ error: 'Invalid Admin ID or Password.' });
        }
        await writeAudit('ADMIN_LOGIN_SUCCESS', `Admin logged in successfully: ${identifier}`, req.ip, identifier);
        return res.json({
          ok: true,
          loginType: 'admin',
          userId: admin.username,
          username: admin.username,
          displayName: admin.display_name || 'System Admin',
          role: admin.role || 'SuperAdmin',
          token: 'admin-token-' + Date.now()
        });
      } else if (identifier.toLowerCase() === 'admin' && password === 'admin123') {
        // Auto-seed default admin if table exists but admin row was missing
        const hash = await bcrypt.hash('admin123', 12);
        await pool.execute(
          'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)',
          ['admin', hash, 'Super Admin', 'SuperAdmin']
        );
        await writeAudit('ADMIN_LOGIN_SUCCESS', `Default admin created and logged in: ${identifier}`, req.ip, identifier);
        return res.json({
          ok: true,
          loginType: 'admin',
          userId: 'admin',
          username: 'admin',
          displayName: 'Super Admin',
          role: 'SuperAdmin',
          token: 'admin-token-' + Date.now()
        });
      }
      return res.status(401).json({ error: 'Invalid Admin Username or Password.' });
    }

    // User authentication with Admin permission checks
    const [uRows] = await pool.execute('SELECT * FROM users WHERE user_id = ?', [identifier]);
    if (uRows.length > 0) {
      const uAcc = uRows[0];
      if (uAcc.is_permitted === 0) {
        await writeAudit('USER_LOGIN_BLOCKED', `Blocked unpermitted user login attempt: ${identifier}`, req.ip, identifier);
        return res.status(403).json({ error: 'Access Denied: Your User ID is pending Admin approval. Please contact Administrator.' });
      }
      const ok = await bcrypt.compare(password, uAcc.password_hash);
      if (!ok) {
        return res.status(401).json({ error: 'Invalid User ID or Password.' });
      }
      await writeAudit('USER_LOGIN_SUCCESS', `User logged in successfully: ${identifier}`, req.ip, identifier);
      return res.json({
        ok: true,
        loginType: 'user',
        userId: uAcc.user_id,
        username: uAcc.user_id,
        displayName: uAcc.display_name || uAcc.user_id,
        role: 'StandardUser',
        token: 'user-token-' + Date.now()
      });
    }

    // Check if application exists (e.g. SKF0001001)
    const [appRows] = await pool.execute('SELECT * FROM applications WHERE app_no = ?', [identifier]);
    if (appRows.length > 0) {
      const aRow = appRows[0];
      if (aRow.status === 'Rejected') {
        return res.status(403).json({ error: 'Application is Rejected. Login is not permitted by Admin.' });
      }
      if (password.length >= 6) {
        const dName = [aRow.first_name, aRow.last_name].filter(Boolean).join(' ') || identifier;
        return res.json({
          ok: true,
          loginType: 'user',
          userId: identifier,
          username: identifier,
          displayName: dName,
          role: 'StandardUser',
          token: 'user-token-' + Date.now()
        });
      }
      return res.status(401).json({ error: 'Invalid password. Must be at least 6 characters.' });
    }

    // Universal fallback: Check if credentials belong to an Admin account
    const [fallbackAdmins] = await pool.execute('SELECT * FROM admins WHERE LOWER(username) = LOWER(?)', [identifier]);
    if (fallbackAdmins.length > 0) {
      const fAdmin = fallbackAdmins[0];
      let ok = await bcrypt.compare(password, fAdmin.password_hash);
      if (!ok && identifier.toLowerCase() === 'admin' && password === 'admin123') {
        const syncedHash = await bcrypt.hash('admin123', 12);
        await pool.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [syncedHash, fAdmin.id]);
        ok = true;
      }
      if (ok) {
        await writeAudit('ADMIN_LOGIN_SUCCESS', `Admin logged in via unified auth: ${identifier}`, req.ip, identifier);
        return res.json({
          ok: true,
          loginType: 'admin',
          userId: fAdmin.username,
          username: fAdmin.username,
          displayName: fAdmin.display_name || 'System Admin',
          role: fAdmin.role || 'SuperAdmin',
          token: 'admin-token-' + Date.now()
        });
      }
    } else if (identifier.toLowerCase() === 'admin' && password === 'admin123') {
      const hash = await bcrypt.hash('admin123', 12);
      await pool.execute(
        'INSERT INTO admins (username, password_hash, display_name, role) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash)',
        ['admin', hash, 'Super Admin', 'SuperAdmin']
      );
      await writeAudit('ADMIN_LOGIN_SUCCESS', `Default admin created and logged in via unified auth: ${identifier}`, req.ip, identifier);
      return res.json({
        ok: true,
        loginType: 'admin',
        userId: 'admin',
        username: 'admin',
        displayName: 'Super Admin',
        role: 'SuperAdmin',
        token: 'admin-token-' + Date.now()
      });
    }

    return res.status(401).json({ error: 'User ID is not permitted or not created by Admin. Please contact Administrator.' });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: 'Server error occurred during login.' });
  }
});

// GET /api/users — list permitted users
app.get('/api/users', async (req, res) => {
  try {
    if (!pool) return res.json(memoryUsers);
    const [rows] = await pool.execute('SELECT id, user_id, display_name, application_no, is_permitted, created_at, approved_at FROM users ORDER BY id DESC');
    res.json(rows.length > 0 ? rows : memoryUsers);
  } catch (e) {
    res.json(memoryUsers);
  }
});

// POST /api/users — create / register a new User ID (requires Admin approval by default)
app.post('/api/users', async (req, res) => {
  try {
    const { userId, password, displayName, applicationNo, isPermitted, securityQuestion, securityAnswer } = req.body;
    if (!userId || !password) return res.status(400).json({ error: 'User ID and Password are required.' });

    const permitStatus = isPermitted !== undefined ? (isPermitted ? 1 : 0) : 0; // Default 0 = Pending Approval
    const cleanId = userId.trim();
    const disp = displayName ? displayName.trim() : cleanId;
    const nowTime = new Date();

    const secQHash = securityAnswer ? await bcrypt.hash(securityAnswer.trim().toLowerCase(), 12) : null;

    // Keep memoryUsers updated
    const existingIdx = memoryUsers.findIndex(u => u.user_id.toLowerCase() === cleanId.toLowerCase());
    if (existingIdx >= 0) {
      memoryUsers[existingIdx].display_name = disp;
      memoryUsers[existingIdx].is_permitted = permitStatus;
      if (securityQuestion) memoryUsers[existingIdx].security_question = securityQuestion;
      if (secQHash) memoryUsers[existingIdx].security_answer_hash = secQHash;
      if (permitStatus) memoryUsers[existingIdx].approved_at = nowTime;
    } else {
      memoryUsers.unshift({
        id: memoryUsers.length + 1,
        user_id: cleanId,
        display_name: disp,
        application_no: applicationNo || '',
        is_permitted: permitStatus,
        security_question: securityQuestion || null,
        security_answer_hash: secQHash || null,
        created_at: nowTime,
        approved_at: permitStatus ? nowTime : null
      });
    }

    if (pool) {
      const hash = await bcrypt.hash(password, 12);
      await pool.execute(
        'INSERT INTO users (user_id, password_hash, display_name, application_no, is_permitted, approved_at, security_question, security_answer_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), display_name = VALUES(display_name), is_permitted = VALUES(is_permitted), approved_at = VALUES(approved_at), security_question = VALUES(security_question), security_answer_hash = VALUES(security_answer_hash)',
        [cleanId, hash, disp, applicationNo || '', permitStatus, permitStatus ? nowTime : null, securityQuestion || null, secQHash]
      );
      await writeAudit('USER_REGISTERED', `User registered User ID: ${cleanId} (Permitted: ${permitStatus})`, req.ip, cleanId);
    }
    res.status(201).json({ ok: true, userId: cleanId, displayName: disp, isPermitted: permitStatus });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/users/:id/permit — Admin approves/revokes user access
app.patch('/api/users/:id/permit', async (req, res) => {
  try {
    const { isPermitted } = req.body;
    const permittedVal = isPermitted ? 1 : 0;
    const targetId = req.params.id;
    const nowStamp = permittedVal ? new Date() : null;

    // Update memoryUsers
    const memUser = memoryUsers.find(u => String(u.id) === String(targetId) || u.user_id.toLowerCase() === String(targetId).toLowerCase());
    if (memUser) {
      memUser.is_permitted = permittedVal;
      memUser.approved_at = nowStamp;
    }

    if (pool) {
      if (permittedVal) {
        await pool.execute('UPDATE users SET is_permitted = 1, approved_at = CURRENT_TIMESTAMP WHERE id = ? OR user_id = ?', [asIntId(targetId), String(targetId)]);
      } else {
        await pool.execute('UPDATE users SET is_permitted = 0, approved_at = NULL WHERE id = ? OR user_id = ?', [asIntId(targetId), String(targetId)]);
      }
      await writeAudit('USER_PERMISSION_CHANGED', `User ID ${targetId} permission updated to ${permittedVal ? 'Approved' : 'Revoked'}`, req.ip, 'admin');
    }
    res.json({ ok: true, is_permitted: permittedVal, approved_at: nowStamp });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/users/:id/reset-password — Admin resets password for a user
app.post('/api/users/:id/reset-password', async (req, res) => {
  try {
    const { newPassword } = req.body;
    const targetId = req.params.id;
    if (!newPassword || newPassword.trim().length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const cleanPass = newPassword.trim();
    const hash = await bcrypt.hash(cleanPass, 12);

    let foundUser = targetId;
    const memUser = memoryUsers.find(u => String(u.id) === String(targetId) || u.user_id.toLowerCase() === String(targetId).toLowerCase());
    if (memUser) {
      foundUser = memUser.user_id;
    }

    if (pool) {
      const [resUpdate] = await pool.execute('UPDATE users SET password_hash = ? WHERE id = ? OR LOWER(user_id) = LOWER(?)', [hash, asIntId(targetId), String(targetId)]);
      if (resUpdate.affectedRows === 0) {
        return res.status(404).json({ error: 'User account not found.' });
      }
      await writeAudit('ADMIN_RESET_USER_PASSWORD', `Admin reset password for User: ${foundUser}`, req.ip, 'admin');
    }

    res.json({ ok: true, message: `Password reset successfully for ${foundUser}.` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/users/:id — Admin permanently deletes a user account
app.delete('/api/users/:id', async (req, res) => {
  try {
    const targetId = req.params.id;
    let deletedUid = targetId;

    // Update memoryUsers
    const memIdx = memoryUsers.findIndex(u => String(u.id) === String(targetId) || u.user_id.toLowerCase() === String(targetId).toLowerCase());
    if (memIdx >= 0) {
      deletedUid = memoryUsers[memIdx].user_id;
      memoryUsers.splice(memIdx, 1);
    }

    if (pool) {
      const [uRows] = await pool.execute('SELECT user_id FROM users WHERE id = ? OR user_id = ?', [asIntId(targetId), String(targetId)]);
      if (uRows.length > 0) deletedUid = uRows[0].user_id;
      await pool.execute('DELETE FROM users WHERE id = ? OR user_id = ?', [asIntId(targetId), String(targetId)]);
      await writeAudit('USER_DELETED', `Admin deleted user account: ${deletedUid}`, req.ip, 'admin');
    }
    res.json({ ok: true, message: `User ${deletedUid} deleted successfully.` });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/admins — create a new Admin account
app.post('/api/admins', async (req, res) => {
  try {
    const { username, password, displayName, role, securityQuestion, securityAnswer } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and Password are required.' });

    if (!pool) {
      return res.status(201).json({ ok: true, username, displayName });
    }

    const hash = await bcrypt.hash(password, 12);
    const secQHash = securityAnswer ? await bcrypt.hash(securityAnswer.trim().toLowerCase(), 12) : null;
    await pool.execute(
      'INSERT INTO admins (username, password_hash, display_name, role, security_question, security_answer_hash) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), security_question = VALUES(security_question), security_answer_hash = VALUES(security_answer_hash)',
      [username.trim(), hash, displayName || username, role || 'Admin', securityQuestion || null, secQHash]
    );
    await writeAudit('ADMIN_CREATED', `Created Admin account: ${username}`, req.ip, 'admin');
    res.status(201).json({ ok: true, username, displayName });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/admins — list all admin accounts (no password hashes)
app.get('/api/admins', async (req, res) => {
  try {
    if (!pool) {
      return res.json([{ id: 1, username: 'admin', display_name: 'Super Admin', role: 'SuperAdmin', created_at: new Date().toISOString() }]);
    }
    let rows;
    try {
      [rows] = await pool.execute('SELECT id, username, display_name, role, created_at FROM admins ORDER BY id ASC');
    } catch (colErr) {
      // Fallback if created_at column doesn't exist yet
      [rows] = await pool.execute('SELECT id, username, display_name, role FROM admins ORDER BY id ASC');
    }
    res.json(rows);
  } catch (e) {
    console.error('GET /api/admins error:', e);
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/admins/:id — delete an admin account (lockout protection)
app.delete('/api/admins/:id', async (req, res) => {
  try {
    const targetId = req.params.id;
    if (!pool) {
      return res.json({ ok: true, message: 'Standalone mode — no DB action.' });
    }

    // Prevent deleting the last admin
    const [countRows] = await pool.execute('SELECT COUNT(*) AS cnt FROM admins');
    if (countRows[0].cnt <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last admin account. At least one admin must remain.' });
    }

    // Find admin for audit trail
    const [adminRows] = await pool.execute('SELECT username FROM admins WHERE id = ? OR username = ?', [asIntId(targetId), String(targetId)]);
    const deletedName = adminRows.length > 0 ? adminRows[0].username : targetId;

    await pool.execute('DELETE FROM admins WHERE id = ? OR username = ?', [asIntId(targetId), String(targetId)]);
    await writeAudit('ADMIN_DELETED', `Deleted admin account: ${deletedName}`, req.ip, 'admin');
    res.json({ ok: true, message: `Admin "${deletedName}" deleted successfully.` });
  } catch (e) {
    console.error('DELETE /api/admins/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Helper to convert database row to DM record JSON object
function rowToDmRecord(r) {
  if (!r) return null;
  return {
    id: r.id,
    month: r.month || '',
    entity: r.entity || '',
    connector: r.connector || '',
    applicant: r.applicant || '',
    employer: r.employer || '',
    category: r.category || '',
    bank: r.bank || '',
    rmName: r.rm_name || '',
    product: r.product || '',
    program: r.program || '',
    creditProgram: r.credit_program || '',
    loginDate: r.login_date || '',
    appliedAmount: r.applied_amount || '',
    decisionDate: r.decision_date || '',
    decision: r.decision || '',
    sanctionAmount: r.sanction_amount || '',
    disbDate: r.disb_date || '',
    disbAmount: r.disb_amount || '',
    li: r.li || '',
    gi: r.gi || '',
    pf: r.pf || '',
    roi: r.roi || '',
    emi: r.emi || '',
    tenure: r.tenure || '',
    pdcAmount: r.pdc_amount || '',
    pdcDate: r.pdc_date || '',
    queries: r.queries || '',
    appId: r.app_id || '',
    noiDate: r.noi_date || '',
    remark: r.remark || '',
    createdAt: r.created_at || null,
    updatedAt: r.updated_at || null,
  };
}

function mapEmploymentCategoryToDm(applicantType) {
  if (!applicantType) return 'Salaried';
  const val = String(applicantType).trim().toLowerCase();
  if (val.includes('business') || val.includes('self')) return 'Business';
  if (val.includes('salaried') || val.includes('pvt')) return 'Salaried';
  return applicantType;
}

function appRowToDmPayload(app, tr = {}) {
  const createdDate = app.created_at ? new Date(Number(app.created_at)) : new Date();
  const monthStr = createdDate.toLocaleString('en-US', { month: 'short' }) + '-' + String(createdDate.getFullYear()).slice(-2);
  const formattedDate = createdDate.toISOString().split('T')[0];

  const fullName = [app.first_name, app.middle_name, app.last_name].filter(Boolean).join(' ').trim();
  const employer = app.employer_name || app.business_name || '';

  const bankNameSet = [];
  const addBankName = (n) => {
    const clean = String(n || '').trim();
    if (clean && !bankNameSet.some(x => x.toLowerCase() === clean.toLowerCase())) {
      bankNameSet.push(clean);
    }
  };
  if (app.branch) addBankName(app.branch);
  if (app.bank_accounts_json) {
    try {
      const banks = typeof app.bank_accounts_json === 'string' ? JSON.parse(app.bank_accounts_json) : app.bank_accounts_json;
      if (Array.isArray(banks)) {
        banks.forEach(b => { if (b && b.bankName) addBankName(b.bankName); });
      }
    } catch (e) { }
  }
  const combinedBankNames = bankNameSet.join(', ');

  let decision = 'LOGIN';
  if (app.status === 'Approved') decision = 'SANCTION';
  else if (app.status === 'Closed') decision = 'DISBURSED';
  else if (app.status === 'Rejected') decision = 'REJECTED';
  if (tr.decision) decision = tr.decision;

  return {
    month: tr.month || monthStr,
    entity: tr.entity || 'SkyFinserv',
    connector: tr.connector || app.connector || '',
    applicant: fullName || 'Applicant',
    employer: tr.business_employer || employer,
    category: tr.category ? tr.category : mapEmploymentCategoryToDm(app.applicant_type || app.applicantType || 'Salaried'),
    bank: tr.bank_nbfc || combinedBankNames || 'TBD',
    rmName: tr.rm_name || tr.sm_name || app.rm_name || '',
    product: (() => {
      let p = tr.product || app.assigned_product || app.loan_products || '';
      if (typeof p === 'string' && p.trim().startsWith('[')) {
        try {
          const arr = JSON.parse(p);
          if (Array.isArray(arr)) return arr.join(', ');
        } catch { }
      }
      return Array.isArray(p) ? p.join(', ') : String(p || '');
    })(),
    program: tr.program || tr.fresh_bt_topup || app.deal_type || 'FRESH',
    creditProgram: tr.credit_program || app.credit_program || app.loan_purpose || 'INCOME',
    loginDate: tr.login_date || formattedDate,
    appliedAmount: tr.applied_amount || app.requested_amount || '',
    decisionDate: tr.decision_date || formattedDate,
    decision: decision,
    sanctionAmount: tr.sanctioned_amount || app.requested_amount || '',
    disbDate: tr.disb_date || '',
    disbAmount: tr.disb_amount || '',
    li: tr.ll || '',
    gi: tr.gx || '',
    pf: tr.pf || '',
    roi: tr.roi || '',
    emi: tr.emi || '',
    tenure: tr.tenure || app.tenure_months || '',
    pdcAmount: tr.dd_rtgs_amount || '',
    pdcDate: tr.dd_rtgs_date || '',
    queries: tr.deviation || '',
    appId: app.app_no || '',
    noiDate: tr.noi || '',
    remark: tr.remark || '',
  };
}

// POST /api/dm-records/sync — Bulk Sync applications to dm_records
app.post('/api/dm-records/sync', async (req, res) => {
  try {
    const [[apps], [existingDm], [allTracking]] = await Promise.all([
      pool.execute('SELECT * FROM applications ORDER BY id DESC'),
      pool.execute('SELECT app_id FROM dm_records WHERE app_id IS NOT NULL AND app_id != ""'),
      pool.execute('SELECT * FROM loan_tracking')
    ]);
    const existingAppIds = new Set(existingDm.map(r => r.app_id));
    const trackingByAppId = new Map(allTracking.map(t => [String(t.application_id), t]));

    let createdCount = 0;
    for (const appRow of apps) {
      const tr = trackingByAppId.get(String(appRow.id)) || {};
      const payload = appRowToDmPayload(appRow, tr);

      if (appRow.app_no && existingAppIds.has(appRow.app_no)) {
        await pool.execute(
          `UPDATE dm_records SET
            entity = COALESCE(NULLIF(?, ''), entity),
            connector = COALESCE(NULLIF(?, ''), connector),
            applicant = CASE WHEN ? IS NOT NULL AND ? != '' AND ? != 'Applicant' THEN ? ELSE applicant END,
            employer = COALESCE(NULLIF(?, ''), employer),
            category = COALESCE(NULLIF(?, ''), category),
            bank = CASE WHEN ? IS NOT NULL AND ? != '' AND ? != 'TBD' THEN ? ELSE bank END,
            rm_name = COALESCE(NULLIF(?, ''), rm_name),
            product = COALESCE(NULLIF(?, ''), product),
            applied_amount = COALESCE(NULLIF(?, ''), applied_amount),
            tenure = COALESCE(NULLIF(?, ''), tenure)
           WHERE app_id = ?`,
          [
            payload.entity,
            payload.connector,
            payload.applicant, payload.applicant, payload.applicant, payload.applicant,
            payload.employer,
            payload.category,
            payload.bank, payload.bank, payload.bank, payload.bank,
            payload.rmName,
            payload.product,
            String(payload.appliedAmount ?? ''),
            String(payload.tenure ?? ''),
            appRow.app_no
          ]
        );
        continue;
      }

      await pool.execute(
        `INSERT INTO dm_records (
          month, entity, connector, applicant, employer, category,
          bank, rm_name, product, program, credit_program, login_date,
          applied_amount, decision_date, decision, sanction_amount,
          disb_date, disb_amount, li, gi, pf, roi, emi, tenure,
          pdc_amount, pdc_date, queries, app_id, noi_date, remark
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          payload.month, payload.entity, payload.connector, payload.applicant, payload.employer, payload.category,
          payload.bank, payload.rmName, payload.product, payload.program, payload.creditProgram, payload.loginDate,
          payload.appliedAmount, payload.decisionDate, payload.decision, payload.sanctionAmount,
          payload.disbDate, payload.disbAmount, payload.li, payload.gi, payload.pf, payload.roi, payload.emi, payload.tenure,
          payload.pdcAmount, payload.pdcDate, payload.queries, payload.appId, payload.noiDate, payload.remark
        ].map(v => (v !== undefined && v !== null) ? v : null)
      );
      createdCount++;
    }

    const [allRows] = await pool.execute('SELECT * FROM dm_records ORDER BY created_at DESC');
    try {
      await syncAndSaveMasterExcelFile();
    } catch (saveErr) {
      console.warn('Sync Excel write warning:', saveErr.message);
    }
    res.json({ synced: createdCount, records: allRows.map(rowToDmRecord) });
  } catch (e) {
    console.error('POST /api/dm-records/sync error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/dm-records/bulk — upsert records directly into MySQL dm_records
app.post('/api/dm-records/bulk', async (req, res) => {
  try {
    const records = req.body;
    if (!Array.isArray(records) || !records.length) return res.json({ success: true, inserted: 0 });
    let count = 0;
    for (const d of records) {
      let existingId = null;
      if (d.id) {
        const [rows] = await pool.execute('SELECT id FROM dm_records WHERE id = ?', [d.id]);
        if (rows.length > 0) existingId = rows[0].id;
      }
      if (!existingId && d.appId) {
        const [rows] = await pool.execute('SELECT id FROM dm_records WHERE app_id = ?', [d.appId]);
        if (rows.length > 0) existingId = rows[0].id;
      }

      if (existingId) {
        await pool.execute(
          `UPDATE dm_records SET
            month = ?, entity = ?, connector = ?, applicant = ?, employer = ?, category = ?,
            bank = ?, rm_name = ?, product = ?, program = ?, credit_program = ?, login_date = ?,
            applied_amount = ?, decision_date = ?, decision = ?, sanction_amount = ?,
            disb_date = ?, disb_amount = ?, li = ?, gi = ?, pf = ?, roi = ?, emi = ?, tenure = ?,
            pdc_amount = ?, pdc_date = ?, queries = ?, app_id = ?, noi_date = ?, remark = ?
           WHERE id = ?`,
          [
            d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
            d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
            d.appliedAmount || '', d.decisionDate || '', d.decision || '', d.sanctionAmount || '',
            d.disbDate || '', d.disbAmount || '', d.li || '', d.gi || '', d.pf || '', d.roi || '', d.emi || '', d.tenure || '',
            d.pdcAmount || '', d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || '',
            existingId
          ]
        );
      } else {
        await pool.execute(
          `INSERT INTO dm_records (
            month, entity, connector, applicant, employer, category,
            bank, rm_name, product, program, credit_program, login_date,
            applied_amount, decision_date, decision, sanction_amount,
            disb_date, disb_amount, li, gi, pf, roi, emi, tenure,
            pdc_amount, pdc_date, queries, app_id, noi_date, remark
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
            d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
            d.appliedAmount || '', d.decisionDate || '', d.decision || '', d.sanctionAmount || '',
            d.disbDate || '', d.disbAmount || '', d.li || '', d.gi || '', d.pf || '', d.roi || '', d.emi || '', d.tenure || '',
            d.pdcAmount || '', d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || ''
          ]
        );
      }
      count++;
    }
    try {
      await syncAndSaveMasterExcelFile();
    } catch (saveErr) {
      console.warn('Bulk DM Excel write warning:', saveErr.message);
    }
    res.status(201).json({ success: true, processed: count });
  } catch (e) {
    console.error('POST /api/dm-records/bulk error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/dm-records — Fetch all Data Manager records
app.get('/api/dm-records', async (req, res) => {
  try {
    if (!pool) return res.json(nosqlStore.listDmRecords());
    const [rows] = await pool.execute('SELECT * FROM dm_records ORDER BY created_at DESC');
    res.json(rows.map(rowToDmRecord));
  } catch (e) {
    console.error('GET /api/dm-records error:', e);
    if (nosqlStore.isReady()) return res.json(nosqlStore.listDmRecords());
    res.status(500).json({ error: e.message });
  }
});

// POST /api/dm-records
app.post('/api/dm-records', async (req, res) => {
  try {
    const d = req.body;
    if (!pool) {
      const saved = nosqlStore.saveDmRecord(d);
      return res.status(201).json(saved);
    }
    let existingId = null;
    if (d.appId) {
      const [rows] = await pool.execute('SELECT id FROM dm_records WHERE app_id = ?', [d.appId]);
      if (rows.length > 0) existingId = rows[0].id;
    }
    if (!existingId && d.id) {
      const [rows] = await pool.execute('SELECT id FROM dm_records WHERE id = ?', [d.id]);
      if (rows.length > 0) existingId = rows[0].id;
    }

    if (existingId) {
      await pool.execute(
        `UPDATE dm_records SET
          month = ?, entity = ?, connector = ?, applicant = ?, employer = ?, category = ?,
          bank = ?, rm_name = ?, product = ?, program = ?, credit_program = ?, login_date = ?,
          applied_amount = ?, decision_date = ?, decision = ?, sanction_amount = ?,
          disb_date = ?, disb_amount = ?, li = ?, gi = ?, pf = ?, roi = ?, emi = ?, tenure = ?,
          pdc_amount = ?, pdc_date = ?, queries = ?, app_id = ?, noi_date = ?, remark = ?
         WHERE id = ?`,
        [
          d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
          d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
          d.appliedAmount || '', d.decisionDate || '', d.decision || '', d.sanctionAmount || '',
          d.disbDate || '', d.disbAmount || '', d.li || '', d.gi || '', d.pf || '', d.roi || '', d.emi || '', d.tenure || '',
          d.pdcAmount || '', d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || '',
          existingId
        ]
      );
      const [rows] = await pool.execute('SELECT * FROM dm_records WHERE id = ?', [existingId]);
      const rec = rowToDmRecord(rows[0]);
      try { nosqlStore.saveDmRecord(rec); } catch (_) {}
      return res.json(rec);
    }

    const [result] = await pool.execute(
      `INSERT INTO dm_records (
        month, entity, connector, applicant, employer, category,
        bank, rm_name, product, program, credit_program, login_date,
        applied_amount, decision_date, decision, sanction_amount,
        disb_date, disb_amount, li, gi, pf, roi, emi, tenure,
        pdc_amount, pdc_date, queries, app_id, noi_date, remark
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
        d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
        d.appliedAmount || '', d.decisionDate || '', d.decision || '', d.sanctionAmount || '',
        d.disbDate || '', d.disbAmount || '', d.li || '', d.gi || '', d.pf || '', d.roi || '', d.emi || '', d.tenure || '',
        d.pdcAmount || '', d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || ''
      ]
    );
    const [rows] = await pool.execute('SELECT * FROM dm_records WHERE id = ?', [result.insertId]);
    const rec = rowToDmRecord(rows[0]);
    try { nosqlStore.saveDmRecord(rec); } catch (_) {}
    try {
      await syncAndSaveMasterExcelFile();
    } catch (saveErr) {}
    res.status(201).json(rec);
  } catch (e) {
    console.error('POST /api/dm-records error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Two-way sync helper: keep applications table & per-app Excel aligned when shared fields are edited in Data Manager
async function syncDmRecordToApplication(d) {
  if (!pool || !d || !d.appId) return;
  const appNo = String(d.appId).trim();
  if (!appNo) return;
  try {
    const [appRows] = await pool.execute('SELECT * FROM applications WHERE app_no = ? LIMIT 1', [appNo]);
    if (!appRows || !appRows.length) return;
    const cur = appRows[0];
    const primaryBank = d.bank ? String(d.bank).split(',')[0].trim() : '';
    const newBranch = (primaryBank && primaryBank !== 'TBD') ? primaryBank : cur.branch;
    const newProducts = d.product ? JSON.stringify([String(d.product).trim()]) : cur.loan_products;
    const newConnector = d.connector !== undefined && d.connector !== '' ? d.connector : cur.connector;
    const newRmName = d.rmName !== undefined && d.rmName !== '' ? d.rmName : cur.rm_name;
    const newReqAmt = d.appliedAmount !== undefined && d.appliedAmount !== '' ? cleanNum(d.appliedAmount) : cur.requested_amount;
    const newTenure = d.tenure !== undefined && d.tenure !== '' ? cleanNum(d.tenure) : cur.tenure_months;

    await pool.execute(
      `UPDATE applications SET
        branch = ?, loan_products = ?, connector = ?, rm_name = ?,
        requested_amount = ?, tenure_months = ?
       WHERE id = ?`,
      [newBranch, newProducts, newConnector, newRmName, newReqAmt, newTenure, cur.id]
    );
    const [updated] = await pool.execute('SELECT * FROM applications WHERE id = ?', [cur.id]);
    if (updated && updated.length) {
      await autoArchiveApplicationToFolder(rowToApp(updated[0]));
    }
  } catch (syncErr) {
    console.warn('Two-way DM -> Application sync warning:', syncErr.message);
  }
}

// PUT /api/dm-records/:id
app.put('/api/dm-records/:id', async (req, res) => {
  try {
    const d = req.body;
    if (!pool) {
      const saved = nosqlStore.saveDmRecord({ ...d, id: req.params.id });
      return res.json(saved);
    }
    await pool.execute(
      `UPDATE dm_records SET
        month = ?, entity = ?, connector = ?, applicant = ?, employer = ?, category = ?,
        bank = ?, rm_name = ?, product = ?, program = ?, credit_program = ?, login_date = ?,
        applied_amount = ?, decision_date = ?, decision = ?, sanction_amount = ?,
        disb_date = ?, disb_amount = ?, li = ?, gi = ?, pf = ?, roi = ?, emi = ?, tenure = ?,
        pdc_amount = ?, pdc_date = ?, queries = ?, app_id = ?, noi_date = ?, remark = ?
       WHERE id = ?`,
      [
        d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
        d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
        d.appliedAmount || '', d.decisionDate || '', d.decision || '', d.sanctionAmount || '',
        d.disbDate || '', d.disbAmount || '', d.li || '', d.gi || '', d.pf || '', d.roi || '', d.emi || '', d.tenure || '',
        d.pdcAmount || '', d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || '',
        req.params.id
      ]
    );
    await syncDmRecordToApplication(d);
    const [rows] = await pool.execute('SELECT * FROM dm_records WHERE id = ?', [req.params.id]);
    const rec = rowToDmRecord(rows[0]);
    try { nosqlStore.saveDmRecord(rec); } catch (_) {}
    try {
      await syncAndSaveMasterExcelFile();
    } catch (saveErr) {}
    res.json(rec);
  } catch (e) {
    console.error('PUT /api/dm-records/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

async function cleanUpApplicationFiles(targets) {
  try {
    const list = Array.isArray(targets) ? targets : [targets];
    const cleanTargets = Array.from(new Set(list.map(t => String(t || '').trim()))).filter(t => t && t.length > 0 && t !== 'undefined' && t !== 'null');
    if (!cleanTargets.length) return;

    const dbFolder = await getSettingValue('exportFolder');
    const candidateFolders = Array.from(new Set([
      path.join(__dirname, 'data'),
      dbFolder,
      process.env.DATA_EXPORT_DIR,
      path.join(process.env.USERPROFILE || 'C:\\Users\\Moon Link', 'OneDrive', 'Desktop', 'skyfinserve001'),
      path.join(process.env.USERPROFILE || 'C:\\Users\\Moon Link', 'Desktop', 'skyfinserve001')
    ])).filter(f => f && typeof f === 'string' && fs.existsSync(f));

    for (const folder of candidateFolders) {
      try {
        const files = fs.readdirSync(folder);
        for (const f of files) {
          const lowerF = f.toLowerCase();
          for (const t of cleanTargets) {
            const safeT = t.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
            const rawT = t.toLowerCase();
            if (
              lowerF === `${safeT}.xlsx` ||
              lowerF === `${rawT}.xlsx` ||
              lowerF === `${safeT}.json` ||
              lowerF === `${rawT}.json` ||
              lowerF.startsWith(`skyfinserv_master_application_${safeT}`) ||
              lowerF.startsWith(`skyfinserv_master_application_${rawT}`) ||
              lowerF.startsWith(`skyfinserv_financial_cam_${safeT}`) ||
              lowerF.startsWith(`skyfinserv_financial_cam_${rawT}`)
            ) {
              try {
                fs.unlinkSync(path.join(folder, f));
                console.log(`[DELETE] Successfully unlinked application file from disk: ${path.join(folder, f)}`);
              } catch (delErr) {
                console.warn(`[DELETE] Failed to unlink ${f}:`, delErr.message);
              }
            }
          }
        }
      } catch (fErr) {
        console.warn(`Error cleaning folder ${folder}:`, fErr.message);
      }
      // Also clean up per-application uploaded documents folder (<folder>/documents/<appNo>/)
      try {
        const docsRoot = path.join(folder, 'documents');
        if (fs.existsSync(docsRoot)) {
          for (const t of cleanTargets) {
            const safeDir = t.replace(/[^a-zA-Z0-9._-]/g, '_');
            for (const cand of Array.from(new Set([safeDir, t]))) {
              const docDir = path.join(docsRoot, cand);
              if (fs.existsSync(docDir) && fs.statSync(docDir).isDirectory()) {
                fs.rmSync(docDir, { recursive: true, force: true });
                console.log(`[DELETE] Removed application documents folder: ${docDir}`);
              }
            }
          }
        }
      } catch (docCleanErr) {
        console.warn('Error cleaning application documents folder:', docCleanErr.message);
      }
    }
  } catch (cleanErr) {
    console.warn('File cleanup warning during application deletion:', cleanErr.message);
  }
}

// DELETE /api/dm-records/:id
app.delete('/api/dm-records/:id', async (req, res) => {
  try {
    const idParam = req.params.id;
    let appId = null;
    if (pool) {
      const [existing] = await pool.execute('SELECT app_id FROM dm_records WHERE id = ? OR app_id = ?', [asIntId(idParam), String(idParam)]);
      if (existing && existing.length > 0 && existing[0].app_id) {
        appId = existing[0].app_id;
      }
      if (appId) {
        await pool.execute('DELETE FROM dm_records WHERE id = ? OR app_id = ?', [asIntId(idParam), String(appId)]);
        await pool.execute('DELETE FROM applications WHERE app_no = ? OR id = ?', [String(appId), asIntId(appId)]);
        await pool.execute('DELETE FROM loan_tracking WHERE application_id = ? OR app_id = ?', [asIntId(appId), String(appId)]);
        await pool.execute('DELETE FROM financial_datasheets WHERE application_id = ?', [String(appId)]);
        await cleanUpApplicationFiles([appId]);
      } else {
        await pool.execute('DELETE FROM dm_records WHERE id = ? OR app_id = ?', [asIntId(idParam), String(idParam)]);
      }
    } else {
      memoryDmRecords = (memoryDmRecords || []).filter(r => String(r.id) !== String(idParam) && String(r.app_id || r.appId || '') !== String(idParam));
      memoryApplications = (memoryApplications || []).filter(a => String(a.id) !== String(idParam) && String(a.app_no || a.appNo || '') !== String(idParam));
    }
    try {
      nosqlStore.deleteDmRecord(idParam);
      if (appId) {
        nosqlStore.deleteDmRecord(appId);
        nosqlStore.deleteApplication([appId, idParam]);
      }
    } catch (_) {}
    try {
      await syncAndSaveMasterExcelFile();
    } catch (saveErr) {}
    res.status(200).json({ success: true, message: 'Record deleted' });
  } catch (e) {
    console.error('DELETE /api/dm-records/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ─── Financial Datasheets (CAM & Income Assessment Matrix) Endpoints ─────────
app.get('/api/financial-datasheets', async (req, res) => {
  try {
    if (!pool) return res.json(nosqlStore.listDatasheets());
    const [rows] = await pool.execute('SELECT * FROM financial_datasheets ORDER BY updated_at DESC');
    const result = rows.map(r => ({
      id: r.id,
      title: r.title,
      applicationId: r.application_id,
      datasheet: r.datasheet_json ? JSON.parse(r.datasheet_json) : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
    res.json(result);
  } catch (e) {
    console.error('GET /api/financial-datasheets error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/financial-datasheets', async (req, res) => {
  try {
    const { id, title, applicationId, datasheet } = req.body;
    const appId = applicationId || (datasheet && datasheet.selectedAppId) || '';
    const titleVal = title || 'Financial Datasheet';
    const jsonVal = JSON.stringify(datasheet || {});

    if (!pool) {
      const saved = nosqlStore.saveDatasheet({ id, title: titleVal, applicationId: appId, datasheet: datasheet || {} });
      try { await autoArchiveDatasheetToFolder(saved.datasheet, saved.applicationId); } catch (_) {}
      return res.status(201).json(saved);
    }

    let recordId = id;
    if (!recordId) {
      const [existing] = await pool.execute(
        'SELECT id FROM financial_datasheets WHERE application_id = ? ORDER BY updated_at DESC LIMIT 1',
        [appId]
      );
      if (existing.length > 0) recordId = existing[0].id;
    }

    if (recordId) {
      await pool.execute(
        'UPDATE financial_datasheets SET title = ?, application_id = ?, datasheet_json = ? WHERE id = ?',
        [titleVal, appId, jsonVal, recordId]
      );
    } else {
      const [result] = await pool.execute(
        'INSERT INTO financial_datasheets (title, application_id, datasheet_json) VALUES (?, ?, ?)',
        [titleVal, appId, jsonVal]
      );
      recordId = result.insertId;
    }

    const [rows] = await pool.execute('SELECT * FROM financial_datasheets WHERE id = ?', [recordId]);
    const r = rows[0];
    const parsedDs = JSON.parse(r.datasheet_json);
    const savedSheet = {
      id: r.id,
      title: r.title,
      applicationId: r.application_id,
      datasheet: parsedDs,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
    try { nosqlStore.saveDatasheet(savedSheet); } catch (_) {}
    try {
      await autoArchiveDatasheetToFolder(parsedDs, r.application_id);
    } catch (aErr) {
      console.warn('Datasheet auto archive warning:', aErr.message);
    }
    res.status(201).json(savedSheet);
  } catch (e) {
    console.error('POST /api/financial-datasheets error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/financial-datasheets/:id', async (req, res) => {
  try {
    const { title, applicationId, datasheet } = req.body;
    await pool.execute(
      'UPDATE financial_datasheets SET title = ?, application_id = ?, datasheet_json = ? WHERE id = ?',
      [title || 'Financial Datasheet', applicationId || '', JSON.stringify(datasheet || {}), req.params.id]
    );
    const [rows] = await pool.execute('SELECT * FROM financial_datasheets WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const r = rows[0];
    const parsedDs = JSON.parse(r.datasheet_json);
    try {
      await autoArchiveDatasheetToFolder(parsedDs, r.application_id);
    } catch (aErr) {
      console.warn('Datasheet auto archive warning:', aErr.message);
    }
    res.json({
      id: r.id,
      title: r.title,
      applicationId: r.application_id,
      datasheet: parsedDs,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    });
  } catch (e) {
    console.error('PUT /api/financial-datasheets/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/financial-datasheets', async (req, res) => {
  try {
    await pool.execute('DELETE FROM financial_datasheets');
    res.status(204).end();
  } catch (e) {
    console.error('DELETE /api/financial-datasheets error:', e);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/financial-datasheets/:id', async (req, res) => {
  try {
    await pool.execute('DELETE FROM financial_datasheets WHERE id = ?', [req.params.id]);
    res.status(204).end();
  } catch (e) {
    console.error('DELETE /api/financial-datasheets/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/change-password
app.post('/api/change-password', async (req, res) => {
  const { username, currentPassword, newPassword, newUsername } = req.body;
  const trimmedUsername = typeof username === 'string' ? username.trim() : '';
  const finalUsername = typeof newUsername === 'string' && newUsername.trim() ? newUsername.trim() : trimmedUsername;
  if (!trimmedUsername || !currentPassword || !newPassword)
    return res.status(400).json({ error: 'Current username, current password and new password are required.' });
  try {
    const [rows] = await pool.execute('SELECT * FROM admins WHERE username = ?', [trimmedUsername]);
    if (!rows.length) return res.status(404).json({ error: 'Admin not found.' });
    const ok = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect.' });
    if (finalUsername !== trimmedUsername) {
      const [exists] = await pool.execute('SELECT 1 FROM admins WHERE username = ? LIMIT 1', [finalUsername]);
      if (exists.length) return res.status(409).json({ error: 'That username is already taken.' });
    }
    const hash = await bcrypt.hash(newPassword, 12);
    await pool.execute(
      'UPDATE admins SET username = ?, password_hash = ? WHERE username = ?',
      [finalUsername, hash, trimmedUsername]
    );
    await writeAudit(
      'CHANGE_PASSWORD',
      `Password updated${finalUsername !== trimmedUsername ? ` and username changed to ${finalUsername}` : ''}`,
      req.ip,
      trimmedUsername
    );
    res.json({ username: finalUsername, displayName: rows[0].display_name, role: rows[0].role });
  } catch (e) {
    console.error('Change password error:', e);
    res.status(500).json({ error: 'Server error while updating password.' });
  }
});

// POST /api/reset-password — Forgot Password: reset via security question or master key
app.post('/api/reset-password', async (req, res) => {
  const { loginType, identifier, securityAnswer, newPassword, masterKey } = req.body;
  const trimId = typeof identifier === 'string' ? identifier.trim() : '';
  if (!trimId) return res.status(400).json({ error: 'Username / User ID is required.' });
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });

  try {
    const isAdmin = loginType === 'admin';
    const table = isAdmin ? 'admins' : 'users';
    const idCol = isAdmin ? 'username' : 'user_id';

    // Standalone / offline mode
    if (!pool) {
      if (isAdmin) {
        if (trimId.toLowerCase() !== 'admin') {
          return res.status(404).json({ error: 'No admin account found with that username.' });
        }
        if (masterKey) {
          const envKey = process.env.ENCRYPTION_KEY || 'skyfinserv_dev_key_32bytes_paddd!';
          if (masterKey !== envKey) {
            return res.status(401).json({ error: 'Master Reset Key is incorrect.' });
          }
        }
        return res.json({ ok: true, message: 'Password has been reset successfully.' });
      }

      const memUser = memoryUsers.find(u => u.user_id.toLowerCase() === trimId.toLowerCase());
      if (!memUser) {
        return res.status(404).json({ error: 'No user account found with that User ID.' });
      }
      if (securityAnswer) {
        if (!memUser.security_answer_hash) {
          return res.status(400).json({ error: 'No security question was set for this account. Please use the Master Reset Key instead, or contact the Administrator.' });
        }
        const answerOk = await bcrypt.compare(securityAnswer.trim().toLowerCase(), memUser.security_answer_hash);
        if (!answerOk) {
          return res.status(401).json({ error: 'Security answer is incorrect. Please try again.' });
        }
      } else if (masterKey) {
        const envKey = process.env.ENCRYPTION_KEY || 'skyfinserv_dev_key_32bytes_paddd!';
        if (masterKey !== envKey) {
          return res.status(401).json({ error: 'Master Reset Key is incorrect. Contact Administrator.' });
        }
      } else {
        return res.status(400).json({ error: 'Please provide either the Security Answer or Master Reset Key.' });
      }
      return res.json({ ok: true, message: 'Password has been reset successfully. You can now log in with your new password.' });
    }

    const [rows] = await pool.execute(`SELECT * FROM ${table} WHERE LOWER(${idCol}) = LOWER(?)`, [trimId]);
    if (!rows.length) {
      return res.status(404).json({ error: `No ${isAdmin ? 'admin' : 'user'} account found with that ${isAdmin ? 'username' : 'User ID'}.` });
    }

    const account = rows[0];

    // Method 1: Security question verification
    if (securityAnswer) {
      if (!account.security_answer_hash) {
        return res.status(400).json({ error: 'No security question was set for this account. Please use the Master Reset Key instead, or contact the Administrator.' });
      }
      const answerOk = await bcrypt.compare(securityAnswer.trim().toLowerCase(), account.security_answer_hash);
      if (!answerOk) {
        await writeAudit('PASSWORD_RESET_FAILED', `Failed password reset attempt (wrong security answer) for ${trimId}`, req.ip, trimId);
        return res.status(401).json({ error: 'Security answer is incorrect. Please try again.' });
      }
    }
    // Method 2: Master reset key verification (uses ENCRYPTION_KEY from .env)
    else if (masterKey) {
      const envKey = process.env.ENCRYPTION_KEY || 'skyfinserv_dev_key_32bytes_paddd!';
      if (masterKey !== envKey) {
        await writeAudit('PASSWORD_RESET_FAILED', `Failed password reset attempt (wrong master key) for ${trimId}`, req.ip, trimId);
        return res.status(401).json({ error: 'Master Reset Key is incorrect. Contact Administrator.' });
      }
    } else {
      return res.status(400).json({ error: 'Please provide either the Security Answer or Master Reset Key.' });
    }

    // Reset the password
    const newHash = await bcrypt.hash(newPassword, 12);
    await pool.execute(`UPDATE ${table} SET password_hash = ? WHERE id = ?`, [newHash, account.id]);
    await writeAudit('PASSWORD_RESET_SUCCESS', `Password reset successfully for ${isAdmin ? 'admin' : 'user'}: ${trimId}`, req.ip, trimId);

    res.json({ ok: true, message: 'Password has been reset successfully. You can now log in with your new password.' });
  } catch (e) {
    console.error('Reset password error:', e);
    res.status(500).json({ error: 'Server error while resetting password.' });
  }
});

// GET /api/security-question — Fetch security question for a given username/userId
app.get('/api/security-question', async (req, res) => {
  const { loginType, identifier } = req.query;
  const trimId = typeof identifier === 'string' ? identifier.trim() : '';
  if (!trimId) return res.status(400).json({ error: 'Username / User ID is required.' });

  try {
    const isAdmin = loginType === 'admin';
    const table = isAdmin ? 'admins' : 'users';
    const idCol = isAdmin ? 'username' : 'user_id';

    if (!pool) {
      if (isAdmin) {
        if (trimId.toLowerCase() === 'admin') {
          return res.json({ hasQuestion: false, question: '' });
        }
        return res.status(404).json({ error: 'No admin account found.' });
      }
      const memUser = memoryUsers.find(u => u.user_id.toLowerCase() === trimId.toLowerCase());
      if (!memUser) {
        return res.status(404).json({ error: `No user account found with that User ID.` });
      }
      return res.json({ hasQuestion: !!memUser.security_question, question: memUser.security_question || '' });
    }

    const [rows] = await pool.execute(`SELECT security_question FROM ${table} WHERE LOWER(${idCol}) = LOWER(?)`, [trimId]);
    if (!rows.length) {
      return res.status(404).json({ error: `No ${isAdmin ? 'admin' : 'user'} account found.` });
    }

    const q = rows[0].security_question;
    res.json({ hasQuestion: !!q, question: q || '' });
  } catch (e) {
    res.status(500).json({ error: 'Server error.' });
  }
});

// ═══════════════════════════════════════════════════════════
//  ADMIN APPLICATION ROUTES (no session middleware — HTML
//  handles auth state; add express-session for production)
// ═══════════════════════════════════════════════════════════

// GET /api/applications — list all with tracking
app.get('/api/applications', async (req, res) => {
  try {
    if (!pool) {
      return res.json(nosqlStore.listApplications().map(nosqlDocToClientApp));
    }
    const [[rows], [trRows]] = await Promise.all([
      pool.execute('SELECT * FROM applications ORDER BY created_at DESC'),
      pool.execute('SELECT * FROM loan_tracking')
    ]);
    const trackingMap = new Map();
    for (const t of trRows) {
      trackingMap.set(String(t.application_id), {
        month: t.month, entity: t.entity, connector: t.connector,
        applicant: t.applicant, businessEmployer: t.business_employer,
        category: t.category, mobileNo: t.mobile_no, emailId: t.email_id,
        bankNbfc: t.bank_nbfc, smName: t.sm_name, product: t.product,
        freshBtTopup: t.fresh_bt_topup, creditProgram: t.credit_program,
        loginDate: t.login_date, appliedAmount: t.applied_amount,
        decisionDate: t.decision_date, decision: t.decision,
        sanctionedAmount: t.sanctioned_amount, disbDate: t.disb_date,
        disbAmount: t.disb_amount, ll: t.ll, gx: t.gx, pf: t.pf,
        roi: t.roi, emi: t.emi, tenure: t.tenure,
        ddRtgsAmount: t.dd_rtgs_amount, ddRtgsDate: t.dd_rtgs_date,
        deviation: t.deviation, appId: t.app_id, noi: t.noi, remark: t.remark,
      });
    }
    const apps = rows.map(r => {
      const appObj = rowToApp(r);
      appObj.tracking = trackingMap.get(String(r.id)) || null;
      return appObj;
    });
    res.json(apps);
  } catch (e) {
    console.error('GET /api/applications error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/applications/:id/tracking — save 32 tracking fields
app.patch('/api/applications/:id/tracking', async (req, res) => {
  try {
    const d = req.body;
    if (!pool) {
      nosqlStore.patchApplicationTracking(req.params.id, d);
      return res.status(204).end();
    }
    let appId = req.params.id;
    if (isNaN(Number(appId))) {
      const [appRows] = await pool.execute('SELECT id FROM applications WHERE app_no = ?', [appId]);
      if (appRows.length > 0) appId = appRows[0].id;
    }
    await pool.execute(`
      INSERT INTO loan_tracking (
        application_id, month, entity, connector, applicant, business_employer,
        category, mobile_no, email_id, bank_nbfc, sm_name, product, fresh_bt_topup,
        credit_program, login_date, applied_amount, decision_date, decision,
        sanctioned_amount, disb_date, disb_amount, ll, gx, pf, roi, emi, tenure,
        dd_rtgs_amount, dd_rtgs_date, deviation, app_id, noi, remark
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE
        month=VALUES(month), entity=VALUES(entity), connector=VALUES(connector),
        applicant=VALUES(applicant), business_employer=VALUES(business_employer),
        category=VALUES(category), mobile_no=VALUES(mobile_no), email_id=VALUES(email_id),
        bank_nbfc=VALUES(bank_nbfc), sm_name=VALUES(sm_name), product=VALUES(product),
        fresh_bt_topup=VALUES(fresh_bt_topup), credit_program=VALUES(credit_program),
        login_date=VALUES(login_date), applied_amount=VALUES(applied_amount),
        decision_date=VALUES(decision_date), decision=VALUES(decision),
        sanctioned_amount=VALUES(sanctioned_amount), disb_date=VALUES(disb_date),
        disb_amount=VALUES(disb_amount), ll=VALUES(ll), gx=VALUES(gx), pf=VALUES(pf),
        roi=VALUES(roi), emi=VALUES(emi), tenure=VALUES(tenure),
        dd_rtgs_amount=VALUES(dd_rtgs_amount), dd_rtgs_date=VALUES(dd_rtgs_date),
        deviation=VALUES(deviation), app_id=VALUES(app_id), noi=VALUES(noi),
        remark=VALUES(remark), updated_at=CURRENT_TIMESTAMP`,
      [
        appId,
        d.month || null, d.entity || null, d.connector || null, d.applicant || null, d.businessEmployer || null,
        d.category || null, d.mobileNo || null, d.emailId || null, d.bankNbfc || null, d.smName || null,
        d.product || null, d.freshBtTopup || null, d.creditProgram || null, d.loginDate || null,
        d.appliedAmount || null, d.decisionDate || null, d.decision || null, d.sanctionedAmount || null,
        d.disbDate || null, d.disbAmount || null, d.ll || null, d.gx || null, d.pf || null,
        d.roi || null, d.emi || null, d.tenure || null, d.ddRtgsAmount || null, d.ddRtgsDate || null,
        d.deviation || null, d.appId || null, d.noi || null, d.remark || null,
      ]
    );
    try { nosqlStore.patchApplicationTracking(req.params.id, d); } catch (_) {}
    res.status(204).end();
  } catch (e) {
    console.error('PATCH tracking error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/applications/:id
app.get('/api/applications/:id', async (req, res) => {
  try {
    if (!pool) {
      const found = nosqlStore.getApplication(req.params.id);
      if (!found) return res.status(404).json({ error: 'Not found.' });
      return res.json(nosqlDocToClientApp(found));
    }
    const [rows] = await pool.execute('SELECT * FROM applications WHERE id = ? OR app_no = ?', [asIntId(req.params.id), String(req.params.id)]);
    if (!rows.length) return res.status(404).json({ error: 'Not found.' });
    res.json(rowToApp(rows[0]));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/applications/:id — update full record (from edit modal)
app.put('/api/applications/:id', async (req, res) => {
  try {
    const d = req.body;
    const aadhaarEncrypted = d.aadhaar ? encrypt(d.aadhaar) : undefined;
    if (!pool) {
      const cur = nosqlStore.getApplication(req.params.id);
      if (!cur) return res.status(404).json({ error: 'Application not found' });
      const saved = nosqlStore.saveApplication({ ...cur, ...d, appNo: d.appNo || cur.appNo }, aadhaarEncrypted !== undefined ? aadhaarEncrypted : cur._aadhaarEnc);
      const clientApp = nosqlDocToClientApp(saved);
      try { await autoArchiveApplicationToFolder(clientApp); } catch (_) {}
      return res.json(clientApp);
    }

    const fields = [
      ['status', d.status],
      ['applicant_role', d.applicantRole],
      ['applicant_type', d.applicantType],
      ['loan_category', d.loanCategory],
      ['loan_products', d.loanProducts ? JSON.stringify(d.loanProducts) : undefined],
      ['loan_sub_category', d.loanSubCategory],
      ['deal_type', d.dealType],
      ['cibil_score', d.cibilScore !== undefined ? cleanNum(d.cibilScore) : undefined],
      ['credit_program', d.creditProgram],
      ['assigned_product', d.assignedProduct],
      ['first_name', d.firstName],
      ['middle_name', d.middleName],
      ['last_name', d.lastName],
      ['gender', d.gender],
      ['marital_status', d.maritalStatus],
      ['education', d.education],
      ['residency_status', d.residencyStatus],
      ['dob', d.dob],
      ['father_name', d.fatherName],
      ['mothers_maiden_name', d.mothersMaidenName],
      ['pan_number', d.panNumber],
      ['aadhaar', aadhaarEncrypted],
      ['curr_address', d.currAddress],
      ['curr_city', d.currCity],
      ['curr_state', d.currState],
      ['curr_pincode', d.currPincode],
      ['curr_occupancy', d.currOccupancy],
      ['curr_vintage', d.currVintage],
      ['curr_contact', d.currContact],
      ['perm_address', d.permAddress],
      ['perm_city', d.permCity],
      ['perm_state', d.permState],
      ['perm_pincode', d.permPincode],
      ['perm_occupancy', d.permOccupancy],
      ['perm_vintage', d.permVintage],
      ['perm_distance', d.permDistance],
      ['perm_email', d.permEmail],
      ['perm_contact', d.permContact],
      ['employer_name', d.employerName],
      ['office_address', d.officeAddress],
      ['office_city', d.officeCity],
      ['office_state', d.officeState],
      ['designation', d.designation],
      ['emp_vintage', d.empVintage],
      ['emp_distance', d.empDistance],
      ['emp_email', d.empEmail],
      ['emp_contact', d.empContact],
      ['business_name', d.businessName],
      ['business_type', d.businessType],
      ['business_address', d.businessAddress],
      ['business_city', d.businessCity],
      ['business_state', d.businessState],
      ['business_vintage', d.businessVintage],
      ['gst_number', d.gstNumber],
      ['business_contact', d.businessContact],
      ['connector', d.connector],
      ['app_date', d.appDate],
      ['branch', d.branch],
      ['rm_name', d.rmName],
      ['loan_purpose', d.loanPurpose],
      ['requested_amount', cleanNum(d.requestedAmount)],
      ['tenure_months', cleanNum(d.tenureMonths)],
      ['passport_no', d.passportNo],
      ['voter_id', d.voterId],
      ['driving_licence', d.drivingLicence],
      ['has_coborrower', d.hasCoborrower !== undefined ? (d.hasCoborrower ? 1 : 0) : undefined],
      ['coborrower_json', (d.coborrower !== undefined || d.coborrowers !== undefined) ? ((d.coborrower || d.coborrowers) ? JSON.stringify(d.coborrower || d.coborrowers) : null) : undefined],
      ['industry', d.industry],
      ['experience_years', d.experienceYears],
      ['annual_income', cleanNum(d.annualIncome)],
      ['gross_income', cleanNum(d.grossIncome)],
      ['net_income', cleanNum(d.netIncome)],
      ['incentive', d.incentive !== undefined ? cleanNum(d.incentive) : undefined],
      ['other_income', cleanNum(d.otherIncome)],
      ['rental_income', cleanNum(d.rentalIncome)],
      ['agri_income', cleanNum(d.agriIncome)],
      ['existing_emi', cleanNum(d.existingEmi)],
      ['monthly_obligations', cleanNum(d.monthlyObligations)],
      ['bank_accounts_json', d.bankAccounts !== undefined ? (d.bankAccounts ? JSON.stringify(d.bankAccounts) : null) : undefined],
      ['existing_loans_json', d.existingLoans !== undefined ? (d.existingLoans ? JSON.stringify(d.existingLoans) : null) : undefined],
      ['property_details_json', d.propertyDetails !== undefined ? (d.propertyDetails ? JSON.stringify(d.propertyDetails) : null) : undefined],
      ['business_details_json', d.businessDetails !== undefined ? (d.businessDetails ? JSON.stringify(d.businessDetails) : null) : undefined],
      ['references_json', d.references !== undefined ? (d.references ? JSON.stringify(d.references) : null) : undefined],
      ['documents_checklist_json', d.documentsChecklist !== undefined ? (d.documentsChecklist ? JSON.stringify(d.documentsChecklist) : null) : undefined],
      ['income_details_json', d.incomeDetails !== undefined ? (d.incomeDetails ? JSON.stringify(d.incomeDetails) : null) : undefined],
      ['salary_date', d.salaryDate !== undefined ? (d.salaryDate || '') : undefined],
    ].filter(([, v]) => v !== undefined);

    const setClauses = fields.map(([col]) => `${col} = ?`).join(', ');
    const values = fields.map(([, v]) => v);
    values.push(asIntId(req.params.id), String(req.params.id));

    await pool.execute(`UPDATE applications SET ${setClauses} WHERE id = ? OR app_no = ?`, values);

    const [updated] = await pool.execute('SELECT * FROM applications WHERE id = ? OR app_no = ?', [asIntId(req.params.id), String(req.params.id)]);
    if (!updated.length) return res.status(404).json({ error: 'Application not found' });
    const updatedApp = rowToApp(updated[0]);
    try {
      const payload = appRowToDmPayload(updated[0], {});
      const [existingDm] = await pool.execute('SELECT id FROM dm_records WHERE app_id = ? LIMIT 1', [updated[0].app_no]);
      if (existingDm && existingDm.length > 0) {
        await pool.execute(
          `UPDATE dm_records SET
            applicant = ?, employer = ?, category = ?, bank = ?, rm_name = ?,
            product = ?, connector = ?, applied_amount = ?, tenure = ?
          WHERE id = ?`,
          [
            payload.applicant, payload.employer, payload.category, payload.bank, payload.rmName,
            payload.product, payload.connector, payload.appliedAmount, payload.tenure,
            existingDm[0].id
          ].map(v => (v !== undefined && v !== null) ? v : null)
        );
      }
    } catch { }
    try {
      nosqlStore.saveApplication(updatedApp, updated[0].aadhaar || aadhaarEncrypted);
    } catch (_) {}
    try {
      await autoArchiveApplicationToFolder(updatedApp);
    } catch { }

    res.json(updatedApp);
  } catch (e) {
    console.error('PUT /api/applications/:id error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/applications/:id/status
app.patch('/api/applications/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: 'status required' });
    if (!pool) {
      const updated = nosqlStore.patchApplicationStatus(req.params.id, status);
      if (!updated) return res.status(404).json({ error: 'Application not found' });
      return res.json(nosqlDocToClientApp(updated));
    }
    await pool.execute('UPDATE applications SET status = ? WHERE id = ? OR app_no = ?', [status, asIntId(req.params.id), String(req.params.id)]);
    const [rows] = await pool.execute('SELECT * FROM applications WHERE id = ? OR app_no = ?', [asIntId(req.params.id), String(req.params.id)]);
    if (!rows.length) return res.status(404).json({ error: 'Application not found' });
    const appObj = rowToApp(rows[0]);
    try { nosqlStore.patchApplicationStatus(appObj.appNo, status); } catch (_) {}
    res.json(appObj);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/applications/:id — permanently delete application, its tracking, and associated files
app.delete('/api/applications/:id', async (req, res) => {
  try {
    const idOrAppNo = req.params.id;
    const queryAppNo = req.query.appNo || (req.body && req.body.appNo);

    // Find application first
    let app = null;
    try {
      const [rows] = await pool.execute('SELECT id, app_no FROM applications WHERE id = ? OR app_no = ?', [asIntId(idOrAppNo), String(idOrAppNo)]);
      if (rows && rows.length) app = rows[0];
    } catch { }

    const appId = app ? app.id : idOrAppNo;
    const appNo = app ? app.app_no : (queryAppNo || idOrAppNo);

    // Targets to clean up
    const targets = Array.from(new Set([
      String(appNo || '').trim(),
      String(idOrAppNo || '').trim(),
      String(queryAppNo || '').trim(),
      app ? String(app.app_no || '').trim() : '',
      app ? String(app.id || '').trim() : ''
    ])).filter(t => t && t.length > 0 && t !== 'undefined' && t !== 'null');

    // Delete from applications
    for (const t of targets) {
      try {
        await pool.execute('DELETE FROM applications WHERE id = ? OR app_no = ?', [asIntId(t), String(t)]);
      } catch { }
    }

    // Delete from loan_tracking
    for (const t of targets) {
      try {
        await pool.execute('DELETE FROM loan_tracking WHERE application_id = ? OR app_id = ?', [asIntId(t), String(t)]);
      } catch { }
    }

    // Delete linked Data Manager rows by app_id
    const dmAppTargets = Array.from(new Set([
      String(appNo || '').trim(),
      String(queryAppNo || '').trim(),
      app ? String(app.app_no || '').trim() : '',
      !app ? String(idOrAppNo || '').trim() : ''
    ])).filter(t => t && t.length > 0 && t !== 'undefined' && t !== 'null');
    for (const t of dmAppTargets) {
      try {
        await pool.execute('DELETE FROM dm_records WHERE app_id = ?', [String(t)]);
        await pool.execute('DELETE FROM financial_datasheets WHERE application_id = ?', [String(t)]);
      } catch { }
    }

    // Clean up files across all configured and desktop export folders & rebuild master Excel once
    try { nosqlStore.deleteApplication(targets); } catch (_) {}
    await cleanUpApplicationFiles(targets);
    try {
      await syncAndSaveMasterExcelFile();
    } catch (cleanErr) {
      console.warn('Master Excel sync warning during application deletion:', cleanErr.message);
    }

    res.status(200).json({ success: true, message: 'Application deleted and files cleaned' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/audit-log/clear — wipe all audit log entries
app.delete('/api/audit-log/clear', async (req, res) => {
  try {
    if (pool) await pool.execute('TRUNCATE TABLE audit_log');
    try { nosqlStore.clearAuditLogs(); } catch (_) {}
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/audit-log/:id — delete single audit log entry
app.delete('/api/audit-log/:id', async (req, res) => {
  try {
    if (pool) await pool.execute('DELETE FROM audit_log WHERE id = ?', [req.params.id]);
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/audit-log — fetch audit log entries
app.get('/api/audit-log', async (req, res) => {
  try {
    if (!pool) {
      const rows = nosqlStore.listAuditLogs(500);
      return res.json(rows.map(r => ({
        id: r.id, admin: r.admin_user, action: r.action, detail: r.detail, ip: r.ip_address,
        ts: new Date(r.created_at).toLocaleString('en-IN')
      })));
    }
    const [rows] = await pool.execute('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 500');
    res.json(rows.map(r => ({
      id: r.id,
      admin: r.admin_user,
      action: r.action,
      detail: r.detail,
      ip: r.ip_address,
      ts: new Date(r.created_at).toLocaleString('en-IN'),
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/audit-log — record client audit event in MySQL
app.post('/api/audit-log', async (req, res) => {
  try {
    const { action, detail, adminUser } = req.body;
    if (action) {
      await writeAudit(action, detail || '', req.ip, adminUser || 'system');
    }
    res.status(201).json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Settings File Persistence (Persistent across restarts & offline/standalone) ───
const SETTINGS_FILE = path.join(__dirname, 'app_settings.json');
let _settingsFileCache = null;
let _settingsFileMtimeMs = 0;
const _dbSettingCache = new Map();
const DB_SETTING_CACHE_TTL_MS = 15000;

function getLocalSettingsFromFile() {
  try {
    const stat = fs.statSync(SETTINGS_FILE);
    if (_settingsFileCache && stat.mtimeMs === _settingsFileMtimeMs) {
      return { ..._settingsFileCache };
    }
    const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
    _settingsFileCache = JSON.parse(raw);
    _settingsFileMtimeMs = stat.mtimeMs;
    return { ..._settingsFileCache };
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.warn('Could not read app_settings.json:', e.message);
    }
  }
  return { exportFolder: process.env.DATA_EXPORT_DIR || '' };
}

function saveLocalSettingsToFile(settings) {
  try {
    const current = getLocalSettingsFromFile();
    const merged = { ...current, ...settings };
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(merged, null, 2), 'utf8');
    _settingsFileCache = merged;
    try { _settingsFileMtimeMs = fs.statSync(SETTINGS_FILE).mtimeMs; } catch (_) { _settingsFileMtimeMs = Date.now(); }
    _dbSettingCache.clear();
    return merged;
  } catch (e) {
    console.warn('Could not write app_settings.json:', e.message);
    return settings;
  }
}

function sanitizePath(p) {
  if (!p || typeof p !== 'string') return '';
  let clean = p.trim().replace(/^["']|["']$/g, '');
  // Collapse duplicate backslashes if user typed or escaped them e.g. C:\\Users
  clean = clean.replace(/\\\\+/g, '\\');
  try {
    return path.normalize(clean);
  } catch {
    return clean;
  }
}

async function getSettingValue(key) {
  const cached = _dbSettingCache.get(key);
  if (cached && (Date.now() - cached.ts) < DB_SETTING_CACHE_TTL_MS) {
    return cached.val;
  }
  let resolved = '';
  if (pool) {
    try {
      const [rows] = await pool.execute('SELECT setting_val FROM app_settings WHERE setting_key = ?', [key]);
      if (rows.length && rows[0].setting_val) {
        resolved = key === 'exportFolder' ? sanitizePath(rows[0].setting_val) : rows[0].setting_val;
        _dbSettingCache.set(key, { val: resolved, ts: Date.now() });
        return resolved;
      }
    } catch { }
  }
  const fileSettings = getLocalSettingsFromFile();
  if (fileSettings[key]) {
    resolved = key === 'exportFolder' ? sanitizePath(fileSettings[key]) : fileSettings[key];
    _dbSettingCache.set(key, { val: resolved, ts: Date.now() });
    return resolved;
  }
  if (key === 'exportFolder') {
    resolved = sanitizePath(process.env.DATA_EXPORT_DIR || '');
    _dbSettingCache.set(key, { val: resolved, ts: Date.now() });
    return resolved;
  }
  return '';
}

// GET /api/settings — fetch global system settings (e.g. export folder, custom loans, subcategories) from MySQL
app.get('/api/settings', async (req, res) => {
  try {
    const fileSettings = getLocalSettingsFromFile();
    const settings = { exportFolder: sanitizePath(process.env.DATA_EXPORT_DIR || ''), ...fileSettings };
    if (pool) {
      try {
        const [rows] = await pool.execute('SELECT setting_key, setting_val FROM app_settings');
        rows.forEach(r => {
          if (r.setting_val !== undefined && r.setting_val !== null) {
            try {
              settings[r.setting_key] = JSON.parse(r.setting_val);
            } catch {
              settings[r.setting_key] = r.setting_val;
            }
          }
        });
      } catch { }
    }
    if (settings.exportFolder) {
      settings.exportFolder = sanitizePath(settings.exportFolder);
    }
    settings.nosqlFolder = nosqlStore.getBaseFolder() || settings.nosqlFolder || settings.exportFolder || '';
    settings.nosqlDbDir = nosqlStore.getDbDir() || '';
    res.json(settings);
  } catch (e) {
    const s = getLocalSettingsFromFile();
    if (s.exportFolder) s.exportFolder = sanitizePath(s.exportFolder);
    res.json(s);
  }
});

// POST /api/settings — update global system settings in MySQL app_settings
app.post('/api/settings', async (req, res) => {
  try {
    const body = req.body || {};
    if (body.exportFolder) {
      body.exportFolder = sanitizePath(body.exportFolder);
    }
    if (body.nosqlFolder) {
      body.nosqlFolder = sanitizePath(body.nosqlFolder);
    }
    saveLocalSettingsToFile(body);
    try { nosqlStore.saveSettings(body); } catch (_) {}

    if (pool) {
      for (const [k, v] of Object.entries(body)) {
        const valStr = (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v !== undefined ? v : '');
        try {
          await pool.execute(
            'INSERT INTO app_settings (setting_key, setting_val) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_val = ?',
            [k, valStr, valStr]
          );
        } catch (err) {
          console.warn(`Could not update DB app_settings for ${k}:`, err.message);
        }
      }
    }

    if (body.exportFolder) {
      try {
        if (!fs.existsSync(body.exportFolder)) {
          fs.mkdirSync(body.exportFolder, { recursive: true });
        }
      } catch (mkdirErr) {
        console.warn('Could not create export folder:', mkdirErr.message);
      }

      // Automatically sync applications and master excel directly to the new export folder
      try {
        await syncAndSaveMasterExcelFile();
      } catch (syncErr) {
        console.warn('Sync to new export folder warning:', syncErr.message);
      }
    }
    res.json({ success: true, settings: body });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/browse-directory — List subdirectories on the computer for in-browser directory browsing
app.get('/api/browse-directory', async (req, res) => {
  try {
    let reqPath = req.query.path ? String(req.query.path).trim() : '';
    if (reqPath) reqPath = sanitizePath(reqPath);
    if (!reqPath || !fs.existsSync(reqPath)) {
      const configured = await getSettingValue('exportFolder');
      if (configured && fs.existsSync(configured)) {
        reqPath = configured;
      } else {
        const oneDriveDesktop = path.join(os.homedir(), 'OneDrive', 'Desktop');
        if (fs.existsSync(oneDriveDesktop)) {
          reqPath = oneDriveDesktop;
        } else {
          reqPath = path.join(os.homedir(), 'Desktop');
        }
      }
    }
    reqPath = path.resolve(reqPath);
    const parentPath = path.dirname(reqPath) !== reqPath ? path.dirname(reqPath) : null;
    let dirs = [];
    try {
      dirs = fs.readdirSync(reqPath, { withFileTypes: true })
        .filter(d => {
          try {
            return d.isDirectory() && !d.name.startsWith('.') && !d.name.startsWith('$');
          } catch { return false; }
        })
        .map(d => d.name)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    } catch (e) {
      dirs = [];
    }

    const home = os.homedir();
    const shortcuts = [
      { name: 'Desktop', path: fs.existsSync(path.join(home, 'OneDrive', 'Desktop')) ? path.join(home, 'OneDrive', 'Desktop') : path.join(home, 'Desktop') },
      { name: 'Downloads', path: path.join(home, 'Downloads') },
      { name: 'Documents', path: fs.existsSync(path.join(home, 'OneDrive', 'Documents')) ? path.join(home, 'OneDrive', 'Documents') : path.join(home, 'Documents') },
      ...(fs.existsSync('D:\\') ? [{ name: 'D: Drive', path: 'D:\\' }] : []),
      ...(fs.existsSync('C:\\') ? [{ name: 'C: Drive', path: 'C:\\' }] : [])
    ];

    res.json({
      success: true,
      currentPath: reqPath,
      parentPath: parentPath,
      directories: dirs,
      shortcuts
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/create-directory — Create a new folder on disk
app.post('/api/create-directory', async (req, res) => {
  try {
    const { parentPath, folderName } = req.body || {};
    if (!parentPath || !folderName) {
      return res.status(400).json({ success: false, error: 'parentPath and folderName required.' });
    }
    const cleanName = String(folderName).trim().replace(/[^a-zA-Z0-9_\-\s]/g, '_');
    const newDir = path.join(sanitizePath(parentPath), cleanName);
    if (!fs.existsSync(newDir)) {
      fs.mkdirSync(newDir, { recursive: true });
    }
    res.json({ success: true, folderPath: newDir });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/resolve-folder — Resolve folder name or partial path to absolute Windows path
app.get('/api/resolve-folder', async (req, res) => {
  try {
    let rawName = (req.query.name || '').trim();
    if (!rawName) return res.status(400).json({ success: false, error: 'Name required' });

    if (/^[a-zA-Z]:$/.test(rawName)) rawName += '\\';
    if (path.isAbsolute(rawName) && fs.existsSync(rawName)) {
      return res.json({ success: true, folderPath: rawName });
    }

    const home = os.homedir();
    const oneDriveDesktop = path.join(home, 'OneDrive', 'Desktop');
    const normalDesktop = path.join(home, 'Desktop');
    const desktopPath = fs.existsSync(oneDriveDesktop) ? oneDriveDesktop : normalDesktop;

    if (rawName.toLowerCase() === 'desktop') {
      return res.json({ success: true, folderPath: desktopPath });
    }
    if (rawName.toLowerCase() === 'downloads') {
      return res.json({ success: true, folderPath: path.join(home, 'Downloads') });
    }
    if (rawName.toLowerCase() === 'documents') {
      const docs = fs.existsSync(path.join(home, 'OneDrive', 'Documents')) ? path.join(home, 'OneDrive', 'Documents') : path.join(home, 'Documents');
      return res.json({ success: true, folderPath: docs });
    }

    const driveLetters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(d => `${d}:\\`).filter(d => {
      try { return fs.existsSync(d); } catch { return false; }
    });
    const searchBases = [
      desktopPath,
      ...driveLetters,
      path.join(home, 'Downloads'),
      path.join(home, 'OneDrive', 'Documents'),
      path.join(home, 'Documents')
    ].filter(p => {
      try { return fs.existsSync(p); } catch { return false; }
    });

    // 1. Direct match in search bases
    for (const base of searchBases) {
      const candidate = path.join(base, rawName);
      if (fs.existsSync(candidate)) {
        return res.json({ success: true, folderPath: candidate });
      }
    }

    // 2. Case-insensitive subfolder match in search bases
    for (const base of searchBases) {
      try {
        const entries = fs.readdirSync(base, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && e.name.toLowerCase() === rawName.toLowerCase()) {
            return res.json({ success: true, folderPath: path.join(base, e.name) });
          }
        }
      } catch (_) {}
    }

    // 3. Search 1 level deeper in Desktop and D:\
    for (const base of [desktopPath, 'D:\\'].filter(p => fs.existsSync(p))) {
      try {
        const subs = fs.readdirSync(base, { withFileTypes: true });
        for (const s of subs) {
          if (s.isDirectory() && !s.name.startsWith('.') && !s.name.startsWith('$')) {
            const deepCandidate = path.join(base, s.name, rawName);
            if (fs.existsSync(deepCandidate)) {
              return res.json({ success: true, folderPath: deepCandidate });
            }
          }
        }
      } catch (_) {}
    }

    const defaultCandidate = path.join(searchBases[0] || home, rawName);
    return res.json({ success: true, folderPath: defaultCandidate });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/browse-folder — Open native Windows directory picker dialog and return selected path
app.post('/api/browse-folder', async (req, res) => {
  const { exec } = require('child_process');
  const psScript = `
$ProgressPreference = 'SilentlyContinue';
Add-Type -AssemblyName System.Windows.Forms;
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;
$dialog.Description = 'Select Data Export Folder for SkyFinserv';
$dialog.ShowNewFolderButton = $true;
$topForm = New-Object System.Windows.Forms.Form;
$topForm.TopMost = $true;
if ($dialog.ShowDialog($topForm) -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath);
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  exec(`powershell -NoProfile -STA -EncodedCommand ${encoded}`, { timeout: 45000 }, (err, stdout, stderr) => {
    const folderPath = sanitizePath(stdout || '');
    if (folderPath) {
      return res.json({ success: true, canceled: false, folderPath });
    }
    if (err && !err.killed) {
      console.warn('powershell browse-folder warning:', err.message);
    }
    return res.json({ success: false, canceled: true });
  });
});

// POST /api/open-folder — Open the configured export folder in Windows Explorer
app.post('/api/open-folder', async (req, res) => {
  const { exec } = require('child_process');
  let folder = req.body && req.body.folderPath;
  if (!folder) {
    folder = await getSettingValue('exportFolder');
  }
  if (!folder) {
    return res.status(400).json({ success: false, error: 'No export folder configured.' });
  }
  folder = sanitizePath(folder);
  if (!fs.existsSync(folder)) {
    try {
      fs.mkdirSync(folder, { recursive: true });
    } catch (e) {
      return res.status(500).json({ success: false, error: 'Folder does not exist and could not be created: ' + e.message });
    }
  }
  exec(`explorer.exe "${folder}"`, (err) => {
    if (err) {
      console.warn('Failed to open explorer:', err.message);
    }
  });
  res.json({ success: true, folderPath: folder });
});

// POST /api/export-folder-sync — Force save/sync all applications and Master Excel directly into the configured export folder
app.post('/api/export-folder-sync', async (req, res) => {
  try {
    const folder = await getSettingValue('exportFolder');
    if (!folder) {
      return res.status(400).json({ success: false, error: 'No export folder is configured. Please configure a folder path first.' });
    }
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }
    await syncAndSaveMasterExcelFile();
    res.json({ success: true, folder, message: `Successfully exported all applications and Master Excel to ${folder}` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/db-status — verify live MySQL connection + Local NoSQL Folder store stats
app.get('/api/db-status', async (req, res) => {
  const nosql = nosqlStore.getStatus(Boolean(pool));
  if (!pool) {
    return res.json({
      connected: nosql.enabled,
      mysqlConnected: false,
      mode: nosql.mode,
      database: nosql.enabled ? `NoSQL (${nosql.dbDir})` : 'Disconnected',
      message: nosql.enabled ? 'Running in Local NoSQL Folder Mode (MySQL offline)' : 'MySQL disconnected',
      stats: nosql.counts,
      nosql
    });
  }
  try {
    const [[rows], [appCount], [dmCount], [userCount], [auditCount], [sheetCount]] = await Promise.all([
      pool.execute('SELECT DATABASE() AS db, VERSION() AS version'),
      pool.execute('SELECT COUNT(*) AS count FROM applications'),
      pool.execute('SELECT COUNT(*) AS count FROM dm_records'),
      pool.execute('SELECT COUNT(*) AS count FROM users'),
      pool.execute('SELECT COUNT(*) AS count FROM audit_log'),
      pool.execute('SELECT COUNT(*) AS count FROM financial_datasheets')
    ]);
    res.json({
      connected: true,
      mysqlConnected: true,
      mode: nosql.mode,
      database: rows[0].db,
      version: rows[0].version,
      stats: {
        applications: appCount[0].count,
        dmRecords: dmCount[0].count,
        users: userCount[0].count,
        auditLogs: auditCount[0].count,
        datasheets: sheetCount[0].count
      },
      nosql
    });
  } catch (err) {
    res.json({ connected: nosql.enabled, mysqlConnected: false, mode: nosql.mode, error: err.message, stats: nosql.counts, nosql });
  }
});

// ─── Local NoSQL Folder Management APIs ──────────────────────────────────────
app.get('/api/nosql/status', (req, res) => {
  res.json({ success: true, ...nosqlStore.getStatus(Boolean(pool)) });
});

app.post('/api/nosql/set-folder', async (req, res) => {
  try {
    const rawPath = (req.body && req.body.folderPath) ? String(req.body.folderPath) : '';
    const copyExisting = req.body && req.body.copyExisting !== false;
    const cleanPath = sanitizePath(rawPath);
    if (!cleanPath) {
      return res.status(400).json({ success: false, error: 'Please select or enter a valid local folder path.' });
    }

    // Snapshot existing NoSQL data before switching (for offline copyExisting support)
    const prevSnapshot = (!pool && copyExisting && nosqlStore.isReady()) ? {
      applications: nosqlStore.listApplications(),
      dmRecords: nosqlStore.listDmRecords(),
      datasheets: nosqlStore.listDatasheets(),
      bankProducts: nosqlStore.listBankProducts(),
      users: nosqlStore.listUsers(),
      auditLogs: nosqlStore.listAuditLogs(1000),
      settings: nosqlStore.getSettings()
    } : null;

    const info = nosqlStore.init(cleanPath, { persistPointer: true });
    if (!info) {
      return res.status(400).json({ success: false, error: 'Could not initialize NoSQL folder at: ' + cleanPath });
    }

    // Persist pointer into app_settings.json & MySQL app_settings
    saveLocalSettingsToFile({ nosqlFolder: info.baseFolder });
    if (pool) {
      try {
        await pool.execute(
          'INSERT INTO app_settings (setting_key, setting_val) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_val = ?',
          ['nosqlFolder', info.baseFolder, info.baseFolder]
        );
      } catch (_) {}
    }

    let status;
    if (copyExisting) {
      if (pool) {
        status = await syncMysqlToNoSql();
      } else if (prevSnapshot && (prevSnapshot.applications.length || prevSnapshot.dmRecords.length)) {
        // Only copy into the new folder if the target folder is currently empty or user explicitly wants copy
        status = nosqlStore.mirrorFullSnapshot(prevSnapshot);
      } else {
        status = nosqlStore.getStatus(false);
      }
    } else {
      status = nosqlStore.getStatus(Boolean(pool));
    }

    await writeAudit('NOSQL_FOLDER_UPDATED', `Set Local NoSQL Folder to: ${info.dbDir}`, req.ip, 'admin');
    res.json({ success: true, ...status });
  } catch (err) {
    console.error('POST /api/nosql/set-folder error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/nosql/sync', async (req, res) => {
  try {
    if (!nosqlStore.isReady()) {
      initNoSqlStoreOnBoot();
    }
    const status = pool ? await syncMysqlToNoSql() : nosqlStore.getStatus(false);
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/nosql/open-folder', (req, res) => {
  try {
    const dir = nosqlStore.getDbDir();
    if (!dir || !fs.existsSync(dir)) {
      return res.status(404).json({ success: false, error: 'NoSQL folder is not configured yet.' });
    }
    const { exec } = require('child_process');
    exec(`explorer "${dir.replace(/"/g, '')}"`);
    res.json({ success: true, path: dir });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Per-Application Document Upload Manager (Separate Folder per App Number) ─
const ALLOWED_DOC_EXTS = new Set([
  '.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp',
  '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt'
]);
const DOC_MIME_MAP = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain'
};

async function resolveAppDocumentsDir(appNoRaw, createIfMissing = false) {
  const cleanAppNo = String(appNoRaw || '').trim();
  if (!cleanAppNo) throw new Error('Application Number is required before uploading documents.');
  const safeAppNo = cleanAppNo.replace(/[^a-zA-Z0-9._-]/g, '_');
  const exportFolder = await getSettingValue('exportFolder');
  const baseFolder = nosqlStore.getBaseFolder() || exportFolder || process.env.DATA_EXPORT_DIR || path.join(__dirname, 'data');
  const appDocsDir = path.join(baseFolder, 'documents', safeAppNo);
  if (createIfMissing && !fs.existsSync(appDocsDir)) {
    fs.mkdirSync(appDocsDir, { recursive: true });
  }
  return { safeAppNo, baseFolder, appDocsDir };
}

function readDocsIndex(appDocsDir) {
  const idxPath = path.join(appDocsDir, '_docs_index.json');
  try {
    if (fs.existsSync(idxPath)) {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (_) {}
  return [];
}

function writeDocsIndex(appDocsDir, list) {
  const idxPath = path.join(appDocsDir, '_docs_index.json');
  const tmp = `${idxPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  try { fs.renameSync(tmp, idxPath); } catch (_) { fs.copyFileSync(tmp, idxPath); try { fs.unlinkSync(tmp); } catch (__) {} }
}

// GET /api/applications/:appNo/documents — list all uploaded files inside documents/<AppNo>/
app.get('/api/applications/:appNo/documents', async (req, res) => {
  try {
    const { safeAppNo, appDocsDir } = await resolveAppDocumentsDir(req.params.appNo, false);
    const exists = fs.existsSync(appDocsDir);
    if (!exists) {
      return res.json({ success: true, appNo: req.params.appNo, safeAppNo, folderPath: appDocsDir, exists: false, files: [] });
    }
    const index = readDocsIndex(appDocsDir);
    const metaByName = new Map(index.map(item => [String(item.fileName || '').toLowerCase(), item]));
    const diskFiles = fs.readdirSync(appDocsDir)
      .filter(f => f !== '_docs_index.json' && !f.endsWith('.tmp'))
      .map(f => {
        const full = path.join(appDocsDir, f);
        let stat = null;
        try { stat = fs.statSync(full); } catch (_) {}
        if (!stat || !stat.isFile()) return null;
        const ext = path.extname(f).toLowerCase();
        const meta = metaByName.get(f.toLowerCase()) || {};
        return {
          fileName: f,
          originalName: meta.originalName || f,
          category: meta.category || 'Document',
          applicant: meta.applicant || '',
          remark: meta.remark || '',
          rowIndex: meta.rowIndex !== undefined ? meta.rowIndex : null,
          mimeType: meta.mimeType || DOC_MIME_MAP[ext] || 'application/octet-stream',
          sizeBytes: stat.size,
          sizeKB: Math.max(1, Math.round((stat.size / 1024) * 10) / 10),
          uploadedAt: meta.uploadedAt || stat.mtime.toISOString(),
          viewUrl: `/api/applications/${encodeURIComponent(req.params.appNo)}/documents/${encodeURIComponent(f)}`,
          downloadUrl: `/api/applications/${encodeURIComponent(req.params.appNo)}/documents/${encodeURIComponent(f)}?download=1`
        };
      })
      .filter(Boolean)
      .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));

    res.json({ success: true, appNo: req.params.appNo, safeAppNo, folderPath: appDocsDir, exists: true, files: diskFiles });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST /api/applications/:appNo/documents — upload image/PDF into dedicated documents/<AppNo>/ folder
app.post('/api/applications/:appNo/documents', async (req, res) => {
  try {
    const b = req.body || {};
    const { safeAppNo, appDocsDir } = await resolveAppDocumentsDir(req.params.appNo, true);
    const origName = String(b.fileName || '').trim();
    const rawB64 = String(b.fileDataBase64 || '').trim();
    if (!origName || !rawB64) {
      return res.status(400).json({ success: false, error: 'fileName and fileDataBase64 are required.' });
    }
    const ext = path.extname(origName).toLowerCase();
    if (!ALLOWED_DOC_EXTS.has(ext)) {
      return res.status(400).json({ success: false, error: `Unsupported file type (${ext || 'none'}). Allowed: PDF, Images (JPG/PNG/WEBP/GIF), Office docs.` });
    }

    const cleanB64 = rawB64.includes(',') ? rawB64.split(',').pop() : rawB64;
    const buf = Buffer.from(cleanB64, 'base64');
    if (!buf.length) return res.status(400).json({ success: false, error: 'Empty file payload.' });
    if (buf.length > 25 * 1024 * 1024) {
      return res.status(413).json({ success: false, error: 'File exceeds 25 MB limit.' });
    }

    // Build readable safe filename prefixed by category (avoids silent overwrite)
    const catPrefix = String(b.category || '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24);
    const baseStem = path.basename(origName, ext).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || 'Document';
    const stem = (catPrefix && !baseStem.toLowerCase().startsWith(catPrefix.toLowerCase())) ? `${catPrefix}_${baseStem}` : baseStem;
    let finalName = `${stem}${ext}`;
    let counter = 2;
    while (fs.existsSync(path.join(appDocsDir, finalName))) {
      finalName = `${stem}_${counter}${ext}`;
      counter++;
    }

    const finalPath = path.join(appDocsDir, finalName);
    const tmpPath = `${finalPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, buf);
    try { fs.renameSync(tmpPath, finalPath); } catch (_) { fs.copyFileSync(tmpPath, finalPath); try { fs.unlinkSync(tmpPath); } catch (__) {} }

    const entry = {
      fileName: finalName,
      originalName: origName,
      category: String(b.category || 'Document').trim(),
      applicant: String(b.applicant || '').trim(),
      remark: String(b.remark || '').trim(),
      rowIndex: b.rowIndex !== undefined && b.rowIndex !== null ? Number(b.rowIndex) : null,
      mimeType: b.mimeType || DOC_MIME_MAP[ext] || 'application/octet-stream',
      sizeBytes: buf.length,
      sizeKB: Math.max(1, Math.round((buf.length / 1024) * 10) / 10),
      uploadedAt: new Date().toISOString(),
      viewUrl: `/api/applications/${encodeURIComponent(req.params.appNo)}/documents/${encodeURIComponent(finalName)}`,
      downloadUrl: `/api/applications/${encodeURIComponent(req.params.appNo)}/documents/${encodeURIComponent(finalName)}?download=1`
    };

    const index = readDocsIndex(appDocsDir).filter(x => String(x.fileName || '').toLowerCase() !== finalName.toLowerCase());
    index.unshift(entry);
    writeDocsIndex(appDocsDir, index);

    await writeAudit('DOCUMENT_UPLOADED', `Uploaded "${finalName}" (${entry.sizeKB} KB) for App #${req.params.appNo}`, req.ip, 'admin');
    res.status(201).json({ success: true, appNo: req.params.appNo, safeAppNo, folderPath: appDocsDir, file: entry });
  } catch (err) {
    console.error('POST /api/applications/:appNo/documents error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/applications/:appNo/documents/:fileName — view inline or download uploaded PDF/image
app.get('/api/applications/:appNo/documents/:fileName', async (req, res) => {
  try {
    const { appDocsDir } = await resolveAppDocumentsDir(req.params.appNo, false);
    const safeFile = path.basename(String(req.params.fileName || ''));
    if (!safeFile || safeFile === '_docs_index.json') return res.status(400).json({ error: 'Invalid file name' });
    const full = path.join(appDocsDir, safeFile);
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Document not found' });

    const ext = path.extname(safeFile).toLowerCase();
    const mime = DOC_MIME_MAP[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    const disp = req.query.download === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disp}; filename="${safeFile.replace(/"/g, '')}"`);
    res.sendFile(full);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/applications/:appNo/documents/:fileName — remove an uploaded file from documents/<AppNo>/
app.delete('/api/applications/:appNo/documents/:fileName', async (req, res) => {
  try {
    const { appDocsDir } = await resolveAppDocumentsDir(req.params.appNo, false);
    const safeFile = path.basename(String(req.params.fileName || ''));
    if (!safeFile || safeFile === '_docs_index.json') return res.status(400).json({ error: 'Invalid file name' });
    const full = path.join(appDocsDir, safeFile);
    if (fs.existsSync(full)) fs.unlinkSync(full);

    const index = readDocsIndex(appDocsDir).filter(x => String(x.fileName || '').toLowerCase() !== safeFile.toLowerCase());
    if (fs.existsSync(appDocsDir)) writeDocsIndex(appDocsDir, index);

    await writeAudit('DOCUMENT_DELETED', `Deleted "${safeFile}" from App #${req.params.appNo}`, req.ip, 'admin');
    res.json({ success: true, fileName: safeFile });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/applications/:appNo/documents/open-folder — open documents/<AppNo>/ in Windows Explorer
app.post('/api/applications/:appNo/documents/open-folder', async (req, res) => {
  try {
    const { appDocsDir } = await resolveAppDocumentsDir(req.params.appNo, true);
    const { exec } = require('child_process');
    exec(`explorer "${appDocsDir.replace(/"/g, '')}"`);
    res.json({ success: true, folderPath: appDocsDir });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST /api/save-export-file — Write arbitrary data/export files to disk
app.post('/api/save-export-file', async (req, res) => {
  try {
    const { filePath, folderPath, fileName, data, isBase64 } = req.body;
    let targetFolder = folderPath || (await getSettingValue('exportFolder'));

    let finalPath = filePath;
    if (!finalPath && targetFolder && fileName) {
      finalPath = path.join(targetFolder, fileName);
    }

    if (!finalPath) {
      return res.status(400).json({ success: false, error: 'No destination folder or filename provided.' });
    }

    const dir = path.dirname(finalPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    let buffer;
    if (isBase64) {
      buffer = Buffer.from(data, 'base64');
    } else if (typeof data === 'string') {
      buffer = Buffer.from(data, 'utf8');
    } else if (typeof data === 'object') {
      buffer = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
    } else {
      buffer = Buffer.from(data);
    }

    await fs.promises.writeFile(finalPath, buffer);
    res.json({ success: true, filePath: finalPath, folderPath: dir, fileName: path.basename(finalPath) });
  } catch (err) {
    console.error('Failed to save export file on server:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Import & Sync Application Workbooks ──────────────────────────────────────────
function parseApplicationFromExcelFile(filePath) {
  const wb = XLSX.readFile(filePath);
  const appData = {};

  // Check Sheet 1: MIS Flat Record (if present)
  if (wb.Sheets['MIS Flat Record']) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['MIS Flat Record']);
    if (rows.length > 0) {
      const r = rows[0];
      appData.appNo = r['Application #'] || r['appNo'];
      appData.status = r['Status'] || 'Submitted';
      appData.applicantRole = r['Applying As'] || 'Borrower';
      appData.loanProducts = r['Loan Product(s) Requested'] ? [r['Loan Product(s) Requested']] : ['Business Loan'];
      appData.requestedAmount = r['Requested Amount (₹)'] ? Number(r['Requested Amount (₹)']) : null;
      appData.tenureMonths = r['Tenure (Months)'] ? Number(r['Tenure (Months)']) : null;
      appData.loanPurpose = r['Purpose'] || '';
      appData.firstName = r['First Name'] || '';
      appData.middleName = r['Middle Name'] || '';
      appData.lastName = r['Last Name'] || '';
      appData.gender = r['Gender'] || '';
      appData.dob = r['DOB'] || '';
      appData.panNumber = r['PAN Number'] || '';
      appData.currAddress = r['Current Address'] || '';
      appData.currCity = r['Current City'] || '';
      appData.currState = r['Current State'] || '';
      appData.currPincode = r['Current Pincode'] || '';
      appData.currContact = r['Current Contact'] || '';
      appData.permEmail = r['Permanent Email'] || '';
      appData.employerName = r['Employer / Business Name'] || '';
      appData.businessName = r['Employer / Business Name'] || '';
      appData.branch = r['Bank Name'] || r['Branch'] || r['branch'] || '';
      appData.connector = r['Connector'] || r['connector'] || '';
      appData.applicantType = r['Category'] || r['Applicant Category'] || 'Business / Self-Employed';
      appData.annualIncome = r['Annual Income (₹)'] ? Number(r['Annual Income (₹)']) : null;
      appData.netIncome = r['Net Income (₹)'] ? Number(r['Net Income (₹)']) : null;
      const parsedBanks = [];
      for (let idx = 1; idx <= 10; idx++) {
        const bName = r[`Bank Account #${idx} — Bank Name`];
        const bType = r[`Bank Account #${idx} — Account Type`];
        const bAcc = r[`Bank Account #${idx} — Account No.`];
        const bIfsc = r[`Bank Account #${idx} — IFSC`];
        const bBranch = r[`Bank Account #${idx} — Branch`];
        const bYear = r[`Bank Account #${idx} — Opening Year`];
        if (bName || bAcc || bIfsc) {
          parsedBanks.push({
            bankName: bName ? String(bName) : '',
            accountType: bType ? String(bType) : 'Savings',
            accountNumber: bAcc ? String(bAcc) : '',
            accountNo: bAcc ? String(bAcc) : '',
            ifsc: bIfsc ? String(bIfsc) : '',
            branch: bBranch ? String(bBranch) : '',
            branchName: bBranch ? String(bBranch) : '',
            openingYear: bYear ? String(bYear) : ''
          });
        }
      }
      if (parsedBanks.length > 0) {
        appData.bankAccounts = parsedBanks;
      }
    }
  }

  // Check Sheet: Application Details (Key-Value pairs)
  if (wb.Sheets['Application Details']) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Application Details'], { header: 1 });
    rows.forEach(row => {
      if (!row || row.length < 2) return;
      const k = String(row[0] || '').trim();
      const v = String(row[1] || '').trim();
      if (v === '—' || !v) return;

      if (k === 'Application Number' && !appData.appNo) appData.appNo = v;
      if (k === 'Status' && !appData.status) appData.status = v;
      if (k === 'Bank Name' || k === 'Branch') appData.branch = v;
      if (k === 'Relationship Manager (RM)') appData.rmName = v;
      if (k.includes('Connector')) appData.connector = v;
      if (k === 'Applicant Category') appData.applicantType = v;
      if (k === 'Applicant Role') appData.applicantRole = v;
      if (k === 'Loan Product(s) Requested' && (!appData.loanProducts || !appData.loanProducts.length)) {
        appData.loanProducts = v.split(',').map(s => s.trim());
      }
      if (k === 'Requested Loan Amount (₹)' && !appData.requestedAmount) {
        appData.requestedAmount = Number(v.replace(/[^0-9.]/g, ''));
      }
      if (k === 'Requested Tenure (Months)' && !appData.tenureMonths) {
        appData.tenureMonths = Number(v);
      }
      if (k === 'Loan Purpose') appData.loanPurpose = v;
      if (k === 'Full Name' && !appData.firstName) {
        const parts = v.split(' ');
        appData.firstName = parts[0] || '';
        if (parts.length === 2) {
          appData.lastName = parts[1];
        } else if (parts.length > 2) {
          appData.middleName = parts.slice(1, -1).join(' ');
          appData.lastName = parts[parts.length - 1];
        }
      }
      if (k === 'Current Address') appData.currAddress = v;
      if (k === 'Current City / State / PIN') {
        const parts = v.split(',').map(s => s.trim());
        if (parts[0]) appData.currCity = parts[0];
        if (parts[1]) appData.currState = parts[1];
        if (parts[2]) appData.currPincode = parts[2];
      }
    });
  }

  if (wb.Sheets['Application Details'] && (!appData.bankAccounts || !appData.bankAccounts.length)) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Application Details'], { header: 1 });
    const bankMap = {};
    rows.forEach(row => {
      if (!row || row.length < 2) return;
      const k = String(row[0] || '').trim();
      const v = String(row[1] || '').trim();
      if (!v || v === '—') return;
      const m = k.match(/^Bank Account #(\d+)\s*—\s*(.+)$/i);
      if (m) {
        const idx = Number(m[1]) - 1;
        const field = m[2].trim().toLowerCase();
        if (!bankMap[idx]) bankMap[idx] = { bankName: '', accountType: 'Savings', accountNumber: '', accountNo: '', ifsc: '', branch: '', branchName: '', openingYear: '' };
        if (field.includes('bank name')) bankMap[idx].bankName = v;
        else if (field.includes('account type')) bankMap[idx].accountType = v;
        else if (field.includes('account number') || field.includes('account no')) { bankMap[idx].accountNumber = v; bankMap[idx].accountNo = v; }
        else if (field.includes('ifsc')) bankMap[idx].ifsc = v;
        else if (field.includes('branch')) { bankMap[idx].branch = v; bankMap[idx].branchName = v; }
        else if (field.includes('opening year')) bankMap[idx].openingYear = v;
      }
    });
    const keys = Object.keys(bankMap).map(Number).sort((a, b) => a - b);
    if (keys.length > 0) {
      appData.bankAccounts = keys.map(i => bankMap[i]);
    }
  }
  if (wb.Sheets['Bank Accounts']) {
    try { appData.bankAccounts = XLSX.utils.sheet_to_json(wb.Sheets['Bank Accounts']); } catch { }
  }
  if (wb.Sheets['Existing Loans']) {
    try { appData.existingLoans = XLSX.utils.sheet_to_json(wb.Sheets['Existing Loans']); } catch { }
  }

  return appData;
}

// POST /api/import-application-excel — import or restore an application from an uploaded or server Excel file
app.post('/api/import-application-excel', async (req, res) => {
  try {
    const { filePath, fileData, fileName } = req.body;
    let targetPath = filePath;

    if (!targetPath && fileData && fileName) {
      const tempDir = path.join(__dirname, 'data');
      if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
      targetPath = path.join(tempDir, fileName);
      const buffer = Buffer.from(fileData, 'base64');
      await fs.promises.writeFile(targetPath, buffer);
    }

    if (!targetPath || !fs.existsSync(targetPath)) {
      return res.status(400).json({ success: false, error: 'Excel file not found on server.' });
    }

    const appData = parseApplicationFromExcelFile(targetPath);
    if (!appData.appNo) {
      return res.status(400).json({ success: false, error: 'Could not detect Application Number in the workbook.' });
    }

    // Save or update in database if pool is connected
    if (pool) {
      const [existing] = await pool.execute('SELECT id FROM applications WHERE app_no = ?', [appData.appNo]);
      if (existing.length === 0) {
        await pool.execute(
          `INSERT INTO applications (
            app_no, status, created_at, applicant_role, applicant_type, loan_products,
            first_name, middle_name, last_name, curr_address, curr_city, curr_state, curr_pincode,
            branch, rm_name, loan_purpose, requested_amount, tenure_months,
            bank_accounts_json, existing_loans_json
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            appData.appNo, appData.status || 'Submitted', Date.now(),
            appData.applicantRole || 'Borrower', appData.applicantType || 'Business / Self-Employed',
            JSON.stringify(appData.loanProducts || ['Business Loan']),
            appData.firstName || '', appData.middleName || '', appData.lastName || '',
            appData.currAddress || '', appData.currCity || '', appData.currState || '', appData.currPincode || '',
            appData.branch || '', appData.rmName || '', appData.loanPurpose || '',
            appData.requestedAmount || null, appData.tenureMonths || null,
            JSON.stringify(appData.bankAccounts || []), JSON.stringify(appData.existingLoans || [])
          ]
        );
      }
    }

    res.json({ success: true, application: appData, message: `Application ${appData.appNo} imported successfully.` });
  } catch (err) {
    console.error('Failed to import application excel:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Auto-sync applications from disk/exportFolder into MySQL database
async function autoSyncDiskApplicationsToDb() {
  if (!pool) return;
  try {
    const searchDirs = [
      path.join(__dirname, 'data'),
      await getSettingValue('exportFolder'),
      path.join(os.homedir(), 'Desktop', 'skyfinserve001'),
      path.join(os.homedir(), 'OneDrive', 'Desktop', 'skyfinserve001')
    ].filter(d => d && typeof d === 'string' && fs.existsSync(d));

    for (const dir of searchDirs) {
      try {
        const files = fs.readdirSync(dir);
        for (const f of files) {
          const fullPath = path.join(dir, f);
          if (f === 'SkyFinserv_All_Applications.xlsx' && dir === (await getSettingValue('exportFolder'))) {
            try {
              const wb = XLSX.readFile(fullPath);
              if (wb.Sheets['MIS Flat Record']) {
                const rows = XLSX.utils.sheet_to_json(wb.Sheets['MIS Flat Record']);
                for (const r of rows) {
                  const appNo = r['Application #'] || r['appNo'];
                  if (!appNo) continue;
                  const [existing] = await pool.execute('SELECT id FROM applications WHERE app_no = ?', [appNo]);
                  if (existing.length === 0) {
                    await pool.execute(
                      `INSERT INTO applications (
                        app_no, status, created_at, applicant_role, applicant_type, loan_products,
                        first_name, middle_name, last_name, curr_address, curr_city, curr_state, curr_pincode,
                        branch, connector, rm_name, loan_purpose, requested_amount, tenure_months
                      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                      [
                        appNo, r['Status'] || 'Submitted', Date.now(),
                        r['Applicant Role'] || 'Borrower', r['Category'] || 'Business / Self-Employed',
                        JSON.stringify([r['Loan Product(s) Requested'] || 'Business Loan']),
                        r['First Name'] || '', r['Middle Name'] || '', r['Last Name'] || '',
                        r['Current Address'] || '', r['Current City'] || '', r['Current State'] || '', r['Current Pincode'] || '',
                        r['Branch'] || 'Amravati', r['Connector'] || '', r['RM Name'] || '', r['Purpose'] || '',
                        r['Requested Amount (₹)'] ? Number(r['Requested Amount (₹)']) : null,
                        r['Tenure (Months)'] ? Number(r['Tenure (Months)']) : null
                      ]
                    );
                    console.log(`[DISK-SYNC] Imported ${appNo} from ${f} into MySQL.`);
                  }
                }
              }
            } catch (err) {
              console.warn('[DISK-SYNC] Master excel import notice:', f, err.message);
            }
          }
          if (f.endsWith('.xlsx') && !f.includes('All_Applications') && !f.includes('Optimized_BT') && !f.includes('Financial_CAM') && !f.includes('Loan_Applications')) {
            try {
              const appData = parseApplicationFromExcelFile(fullPath);
              if (appData && appData.appNo) {
                const [existing] = await pool.execute('SELECT id FROM applications WHERE app_no = ?', [appData.appNo]);
                if (existing.length === 0) {
                  await pool.execute(
                    `INSERT INTO applications (
                      app_no, status, created_at, applicant_role, applicant_type, loan_products,
                      first_name, middle_name, last_name, curr_address, curr_city, curr_state, curr_pincode,
                      branch, connector, rm_name, loan_purpose, requested_amount, tenure_months,
                      bank_accounts_json, existing_loans_json
                    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                    [
                      appData.appNo, appData.status || 'Submitted', Date.now(),
                      appData.applicantRole || 'Borrower', appData.applicantType || 'Salaried',
                      JSON.stringify(appData.loanProducts || ['Loan']),
                      appData.firstName || '', appData.middleName || '', appData.lastName || '',
                      appData.currAddress || '', appData.currCity || '', appData.currState || '', appData.currPincode || '',
                      appData.branch || '', appData.connector || '', appData.rmName || '', appData.loanPurpose || '',
                      appData.requestedAmount || null, appData.tenureMonths || null,
                      JSON.stringify(appData.bankAccounts || []), JSON.stringify(appData.existingLoans || [])
                    ]
                  );
                  console.log(`[DISK-SYNC] Auto-imported application ${appData.appNo} into MySQL.`);
                  try {
                    const [apps] = await pool.execute('SELECT * FROM applications WHERE app_no = ?', [appData.appNo]);
                    if (apps.length > 0) {
                      const payload = appRowToDmPayload(apps[0], {});
                      const [existingDm] = await pool.execute('SELECT id FROM dm_records WHERE app_id = ?', [appData.appNo]);
                      if (existingDm.length === 0) {
                        await pool.execute(
                          `INSERT INTO dm_records (
                            month, entity, connector, applicant, employer, category,
                            bank, rm_name, product, program, credit_program, login_date,
                            applied_amount, decision_date, decision, sanction_amount,
                            disb_date, disb_amount, li, gi, pf, roi, emi, tenure,
                            pdc_amount, pdc_date, queries, app_id, noi_date, remark
                          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                          [
                            payload.month, payload.entity, payload.connector, payload.applicant, payload.employer, payload.category,
                            payload.bank, payload.rmName, payload.product, payload.program, payload.creditProgram, payload.loginDate,
                            payload.appliedAmount, payload.decisionDate, payload.decision, payload.sanctionAmount,
                            payload.disbDate, payload.disbAmount, payload.li, payload.gi, payload.pf, payload.roi, payload.emi, payload.tenure,
                            payload.pdcAmount, payload.pdcDate, payload.queries, payload.appId, payload.noiDate, payload.remark
                          ].map(v => (v !== undefined && v !== null) ? v : null)
                        );
                      } else {
                        await pool.execute(
                          `UPDATE dm_records SET
                            entity = COALESCE(NULLIF(entity, ''), ?),
                            connector = COALESCE(NULLIF(connector, ''), ?),
                            applicant = CASE WHEN applicant = 'Applicant' OR applicant = '' THEN ? ELSE applicant END,
                            employer = COALESCE(NULLIF(employer, ''), ?),
                            category = COALESCE(NULLIF(category, ''), ?)
                           WHERE app_id = ?`,
                          [payload.entity, payload.connector, payload.applicant, payload.employer, payload.category, appData.appNo]
                        );
                      }
                    }
                  } catch (dmSyncErr) {
                    console.warn('[DISK-SYNC] dm_records sync warning:', dmSyncErr.message);
                  }
                }
              }
            } catch (pErr) {
              console.warn('[DISK-SYNC] Error parsing excel:', f, pErr.message);
            }
          }
        }
      } catch (dirErr) {
        console.warn('[DISK-SYNC] Directory read error:', dir, dirErr.message);
      }
    }
  } catch (err) {
    console.warn('[DISK-SYNC] Overall warning:', err.message);
  }
}

// GET /api/sync-folder-applications — scan export folder & data/ directory for any restored applications
app.get('/api/sync-folder-applications', async (req, res) => {
  try {
    const restored = [];
    const searchDirs = [
      path.join(__dirname, 'data'),
      await getSettingValue('exportFolder'),
      path.join(os.homedir(), 'Desktop', 'skyfinserve001'),
      path.join(os.homedir(), 'OneDrive', 'Desktop', 'skyfinserve001')
    ].filter(d => d && typeof d === 'string' && fs.existsSync(d));

    for (const dir of searchDirs) {
      try {
        const files = fs.readdirSync(dir);
        for (const f of files) {
          const fullPath = path.join(dir, f);
          if (f.endsWith('.json') && !f.includes('settings')) {
            try {
              const rec = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
              if (rec.appNo) restored.push(rec);
            } catch { }
          } else if (f.endsWith('.xlsx') && !f.includes('All_Applications') && !f.includes('Optimized_BT') && !f.includes('Financial_CAM') && !f.includes('Loan_Applications')) {
            try {
              const rec = parseApplicationFromExcelFile(fullPath);
              if (rec.appNo && !restored.some(r => r.appNo === rec.appNo)) restored.push(rec);
            } catch { }
          }
        }
      } catch { }
    }

    res.json({ success: true, applications: restored });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/archive-application — archive single application from client
app.post('/api/archive-application', async (req, res) => {
  try {
    const appRecord = req.body;
    if (!appRecord) return res.status(400).json({ error: 'Application record required.' });
    await autoArchiveApplicationToFolder(appRecord);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// GET /api/applications/:id/export-excel — download individual application Excel workbook
app.get('/api/applications/:id/export-excel', async (req, res) => {
  try {
    let appRecord = null;
    if (pool) {
      const [rows] = await pool.execute('SELECT * FROM applications WHERE id = ? OR app_no = ?', [asIntId(req.params.id), String(req.params.id)]);
      if (rows && rows.length > 0) appRecord = rowToApp(rows[0]);
    }
    if (!appRecord && typeof memoryApplications !== 'undefined') {
      appRecord = memoryApplications.find(a => String(a.id) === String(req.params.id) || a.appNo === req.params.id);
    }
    if (!appRecord) return res.status(404).json({ error: 'Application not found' });

    let dmRecords = [];
    if (pool) {
      try {
        const [dmRows] = await pool.execute('SELECT * FROM dm_records ORDER BY id ASC');
        dmRecords = (dmRows || []).map(rowToDmRecord);
      } catch {}
    }

    const wb = buildApplicationWorkbook(appRecord, dmRecords);
    const safeAppNo = (appRecord.appNo || appRecord.app_no || 'Application').replace(/[^a-zA-Z0-9_-]/g, '_');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeAppNo}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('Export application excel error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Auto-Fitted Column Width Helper ──────────────────────────────────────────
function fitColumnWidths(aoa, minW = 14, maxW = 50) {
  if (!aoa || !aoa.length) return [];
  const colCount = Math.max(...aoa.map(row => (row ? row.length : 0)));
  const widths = [];
  for (let c = 0; c < colCount; c++) {
    let maxLen = 0;
    for (let r = 0; r < aoa.length; r++) {
      const val = aoa[r] ? aoa[r][c] : '';
      if (val !== null && val !== undefined) {
        const str = String(val).split('\n')[0];
        if (str.length > maxLen) maxLen = str.length;
      }
    }
    widths.push({ wch: Math.min(maxW, Math.max(minW, maxLen + 3)) });
  }
  return widths;
}

const MIS_HEADERS = [
  'Application #', 'Status', 'Applicant Role', 'Category', 'Loan Category', 'Loan Product(s) Requested',
  'Sub Category', 'Deal Type', 'CIBIL Score', 'Credit Program', 'Requested Amount (₹)', 'Tenure (Months)', 'Purpose', 'Bank Name',
  'RM Name', 'Connector', 'Submission Date', 'Full Name', 'First Name', 'Middle Name',
  'Last Name', 'Gender', 'DOB', 'Marital Status', 'PAN Number', 'Aadhaar',
  'Contact Number', 'Email', 'Current Address', 'Current City', 'Current State',
  'Current Pincode', 'Permanent Address', 'Permanent City', 'Permanent State',
  'Permanent Pincode', 'Employer / Business Name', 'Designation', 'Annual Income (₹)', 'Net Income (₹)',
  'Bank Account #1 — Bank Name', 'Bank Account #1 — Account Type', 'Bank Account #1 — Account No.',
  'Bank Account #1 — IFSC', 'Bank Account #1 — Branch', 'Bank Account #1 — Opening Year',
  'Bank Account #2 — Bank Name', 'Bank Account #2 — Account Type', 'Bank Account #2 — Account No.',
  'Bank Account #2 — IFSC', 'Bank Account #2 — Branch', 'Bank Account #2 — Opening Year',
  'All Bank Accounts Summary',
  'Documents Status', 'Pending Docs Count', 'Received Docs Count', 'Required Documents & Status Details'
];

function extractDocumentStatusInfo(a) {
  const dc = (a && a.documentsChecklist && typeof a.documentsChecklist === 'object') ? a.documentsChecklist : {};
  let items = [];
  if (Array.isArray(dc.tabularRemarksItems) && dc.tabularRemarksItems.length) {
    items = dc.tabularRemarksItems
      .filter(it => it && (String(it.applicant || '').trim() || String(it.remark || '').trim() || (Array.isArray(it.uploadedFiles) && it.uploadedFiles.length) || it.uploadedFile))
      .map(it => {
        const files = [];
        if (Array.isArray(it.uploadedFiles)) {
          it.uploadedFiles.forEach(f => {
            const fn = typeof f === 'string' ? f : (f && (f.originalName || f.fileName || f.name));
            if (fn) files.push(fn);
          });
        }
        if (it.uploadedFile && typeof it.uploadedFile === 'string') files.push(it.uploadedFile);
        return {
          applicant: String(it.applicant || '').trim(),
          category: String(it.category || 'General Remark').trim(),
          remark: String(it.remark || '').trim(),
          status: String(it.status || 'Pending').trim().toLowerCase() === 'received' ? 'Received' : 'Pending',
          files: Array.from(new Set(files)).join(', ')
        };
      });
  } else if (Array.isArray(dc.tabularRemarks) && dc.tabularRemarks.length) {
    items = dc.tabularRemarks
      .filter(r => String(r || '').trim())
      .map(r => {
        const s = String(r).trim();
        const isRec = /^\[received\]/i.test(s);
        const clean = s.replace(/^\[(received|pending)\]\s*/i, '');
        return { applicant: '', category: 'General Remark', remark: clean, status: isRec ? 'Received' : 'Pending', files: '' };
      });
  }
  const receivedCount = items.filter(it => it.status === 'Received').length;
  const pendingCount = items.filter(it => it.status !== 'Received').length;
  const overallStatus = items.length === 0
    ? '—'
    : (pendingCount === 0 ? 'All Received' : (receivedCount === 0 ? `Pending (${pendingCount})` : `${pendingCount} Pending / ${receivedCount} Received`));
  const summaryText = items.map(it =>
    `[${it.status}] ${it.applicant ? it.applicant + ' — ' : ''}${it.category ? '(' + it.category + ') ' : ''}${it.remark}${it.files ? ' [File: ' + it.files + ']' : ''}`.trim()
  ).join(' | ');
  return { items, pendingCount, receivedCount, overallStatus, summaryText };
}

function formatAllBankAccountsSummary(banks) {
  if (!Array.isArray(banks) || !banks.length) return '';
  return banks
    .filter(b => b && (b.bankName || b.accountNumber || b.accountNo || b.ifsc))
    .map((b, i) => {
      const acc = b.accountNumber || b.accountNo || '-';
      const br = b.branch || b.branchName || '';
      return `#${i + 1}: ${b.bankName || '-'} | ${b.accountType || '-'} | A/C: ${acc} | IFSC: ${b.ifsc || '-'}${br ? ' | Branch: ' + br : ''}${b.openingYear ? ' | Year: ' + b.openingYear : ''}`;
    })
    .join(' ; ');
}

function combineUniqueBankNames(branchVal, banks) {
  const list = [];
  const add = (v) => {
    const s = String(v || '').trim();
    if (s && !list.some(x => x.toLowerCase() === s.toLowerCase())) list.push(s);
  };
  if (branchVal) add(branchVal);
  if (Array.isArray(banks)) {
    banks.forEach(b => { if (b && b.bankName) add(b.bankName); });
  }
  return list.join(', ');
}

function applicationToMisRow(a) {
  const banks = Array.isArray(a.bankAccounts) ? a.bankAccounts : [];
  const b1 = banks[0] || {};
  const b2 = banks[1] || {};
  const bankNamesCombined = combineUniqueBankNames(a.branch, banks);
  const docInfo = extractDocumentStatusInfo(a);
  return [
    a.appNo || a.app_no || '',
    a.status || 'Submitted',
    a.applicantRole || a.applicant_role || 'Borrower',
    a.applicantType || a.applicant_type || '',
    a.loanCategory || a.loan_category || '',
    Array.isArray(a.loanProducts) ? a.loanProducts.join(', ') : (a.loanProducts || ''),
    a.loanSubCategory || '',
    a.dealType || a.deal_type || '',
    a.cibilScore || a.cibil_score || '',
    a.creditProgram || a.credit_program || '',
    a.requestedAmount !== null && a.requestedAmount !== undefined && a.requestedAmount !== '' ? Number(a.requestedAmount) : '',
    a.tenureMonths !== null && a.tenureMonths !== undefined && a.tenureMonths !== '' ? Number(a.tenureMonths) : '',
    a.loanPurpose || '',
    bankNamesCombined,
    a.rmName || a.rm_name || '',
    a.connector || '',
    a.createdAt ? new Date(Number(a.createdAt)).toLocaleString('en-IN') : (a.appDate || ''),
    [a.firstName, a.middleName, a.lastName].filter(Boolean).join(' '),
    a.firstName || '',
    a.middleName || '',
    a.lastName || '',
    a.gender || '',
    a.dob || '',
    a.maritalStatus || '',
    a.panNumber || a.pan_number || '',
    a.aadhaar || '',
    a.currContact || '',
    a.permEmail || '',
    a.currAddress || '',
    a.currCity || '',
    a.currState || '',
    a.currPincode || '',
    a.permAddress || '',
    a.permCity || '',
    a.permState || '',
    a.permPincode || '',
    a.employerName || a.businessName || '',
    a.designation || '',
    a.annualIncome !== null && a.annualIncome !== undefined && a.annualIncome !== '' ? Number(a.annualIncome) : '',
    a.netIncome !== null && a.netIncome !== undefined && a.netIncome !== '' ? Number(a.netIncome) : '',
    b1.bankName || '', b1.accountType || '', b1.accountNumber || b1.accountNo || '', b1.ifsc || '', b1.branch || b1.branchName || '', b1.openingYear || '',
    b2.bankName || '', b2.accountType || '', b2.accountNumber || b2.accountNo || '', b2.ifsc || '', b2.branch || b2.branchName || '', b2.openingYear || '',
    formatAllBankAccountsSummary(banks),
    docInfo.overallStatus,
    docInfo.pendingCount,
    docInfo.receivedCount,
    docInfo.summaryText
  ];
}

function buildApplicationWorkbook(a, dmRecords = []) {
  const wb = XLSX.utils.book_new();
  const applicantName = [a.firstName, a.middleName, a.lastName].filter(Boolean).join(' ');

  // 1. Sheet 1: MIS Flat Record (Formatted with optimal auto-fitted column widths)
  const misRow = applicationToMisRow(a);
  const wsMis = XLSX.utils.aoa_to_sheet([MIS_HEADERS, misRow]);
  wsMis['!cols'] = fitColumnWidths([MIS_HEADERS, misRow]);
  XLSX.utils.book_append_sheet(wb, wsMis, 'MIS Flat Record');

  // 2. Sheet 2: Application Details (Executive Loan Dossier)
  const summaryAoa = [
    ['SKYFINSERV LOAN ORIGINATION SYSTEM — APPLICATION DOSSIER'],
    ['Generated On:', new Date().toLocaleString('en-IN'), '', 'Application No:', a.appNo || a.app_no || ''],
    ['Status:', a.status || 'Submitted', '', 'Bank Name:', combineUniqueBankNames(a.branch, a.bankAccounts) || '—'],
    [],
    ['1. LOAN & SUBMISSION DETAILS'],
    ['Application Number', a.appNo || a.app_no || '—'],
    ['Application Date / Created', a.createdAt ? new Date(Number(a.createdAt)).toLocaleString('en-IN') : (a.appDate || '—')],
    ['Current Status', a.status || 'Submitted'],
    ['Bank Name', combineUniqueBankNames(a.branch, a.bankAccounts) || '—'],
    ['Relationship Manager (RM)', a.rmName || a.rm_name || '—'],
    ['Connector / Channel Partner', a.connector || '—'],
    ['Applicant Category', a.applicantType || a.applicant_type || '—'],
    ['Applicant Role', a.applicantRole || a.applicant_role || 'Borrower'],
    ['Loan Category', a.loanCategory || a.loan_category || '—'],
    ['Loan Product(s) Requested', Array.isArray(a.loanProducts) ? a.loanProducts.join(', ') : (a.loanProducts || '—')],
    ['Loan Sub Category', a.loanSubCategory || '—'],
    ['Deal / Transaction Type', a.dealType || a.deal_type || '—'],
    ['CIBIL / Credit Score', a.cibilScore || a.cibil_score || '—'],
    ['Credit / Income Program', a.creditProgram || a.credit_program || '—'],
    ['Requested Loan Amount (₹)', a.requestedAmount ? Number(a.requestedAmount).toLocaleString('en-IN') : '—'],
    ['Requested Tenure (Months)', a.tenureMonths ? `${a.tenureMonths} Months` : '—'],
    ['Loan Purpose', a.loanPurpose || '—'],
    [],
    ['2. PRIMARY APPLICANT PROFILE'],
    ['Full Name', applicantName || '—'],
    ['First Name', a.firstName || '—'],
    ['Middle Name', a.middleName || '—'],
    ['Last Name', a.lastName || '—'],
    ['Residency Status', a.residencyStatus || 'Indian'],
    ['Gender', a.gender || '—'],
    ['Date of Birth', a.dob || '—'],
    ['Marital Status', a.maritalStatus || '—'],
    ['Education Level', a.education || '—'],
    ["Father's Name", a.fatherName || '—'],
    ["Mother's Maiden Name", a.mothersMaidenName || '—'],
    ['PAN Number', a.panNumber || a.pan_number || '—'],
    ['Aadhaar Number', a.aadhaar || '—'],
    ['Passport No.', a.passportNo || '—'],
    ['Voter ID', a.voterId || '—'],
    ['Driving Licence', a.drivingLicence || '—'],
    [],
    ['3. CONTACT & RESIDENTIAL ADDRESSES'],
    ['Primary Contact / Mobile', a.currContact || '—'],
    ['Email Address', a.permEmail || '—'],
    ['Current Address', a.currAddress || '—'],
    ['Current City', a.currCity || '—'],
    ['Current State', a.currState || '—'],
    ['Current Pincode', a.currPincode || '—'],
    ['Current Occupancy Type', a.currOccupancy || '—'],
    ['Current Residence Vintage', a.currVintage ? `${a.currVintage} Years` : '—'],
    ['Permanent Address', a.permAddress || '—'],
    ['Permanent City', a.permCity || '—'],
    ['Permanent State', a.permState || '—'],
    ['Permanent Pincode', a.permPincode || '—'],
    ['Permanent Occupancy Type', a.permOccupancy || '—'],
    ['Permanent Residence Vintage', a.permVintage ? `${a.permVintage} Years` : '—'],
    ['Distance from Permanent', a.permDistance || '—'],
    ['Permanent Alternate Contact', a.permContact || '—'],
    [],
    ['4. EMPLOYMENT / BUSINESS & FINANCIAL PROFILE'],
    ['Employer / Business Name', a.employerName || a.businessName || '—'],
    ['Constitution / Business Type', a.businessType || '—'],
    ['Office / Business Address', a.officeAddress || a.businessAddress || '—'],
    ['Designation', a.designation || '—'],
    ['Employment / Business Vintage', (a.empVintage || a.businessVintage) ? `${a.empVintage || a.businessVintage} Years` : '—'],
    ['Industry Sector', a.industry || '—'],
    ['GST Number', a.gstNumber || '—'],
    ['Business Contact', a.businessContact || '—'],
    ['Annual Income (₹)', a.annualIncome ? Number(a.annualIncome).toLocaleString('en-IN') : '—'],
    ['Net Income (₹)', a.netIncome ? Number(a.netIncome).toLocaleString('en-IN') : '—'],
    ['Gross Income (₹)', a.grossIncome ? Number(a.grossIncome).toLocaleString('en-IN') : '—'],
    ['Other Income (₹)', a.otherIncome ? Number(a.otherIncome).toLocaleString('en-IN') : '—'],
    ['Rental Income (₹)', a.rentalIncome ? Number(a.rentalIncome).toLocaleString('en-IN') : '—'],
    ['Agricultural Income (₹)', a.agriIncome ? Number(a.agriIncome).toLocaleString('en-IN') : '—'],
    ['Existing Monthly EMI (₹)', a.existingEmi ? Number(a.existingEmi).toLocaleString('en-IN') : '—'],
    ['Monthly Obligations (₹)', a.monthlyObligations ? Number(a.monthlyObligations).toLocaleString('en-IN') : '—'],
    [],
    ['5. BANKING DETAILS'],
    ...(Array.isArray(a.bankAccounts) && a.bankAccounts.some(b => b && (b.bankName || b.accountNumber || b.accountNo || b.ifsc || b.iwReturn !== undefined || b.owReturn !== undefined))
      ? a.bankAccounts.flatMap((b, i) => [
          [`Bank Account #${i + 1} — Bank Name`, b.bankName || '—'],
          [`Bank Account #${i + 1} — Account Type`, b.accountType || '—'],
          [`Bank Account #${i + 1} — Account Number`, b.accountNumber || b.accountNo || '—'],
          [`Bank Account #${i + 1} — IFSC Code`, b.ifsc || '—'],
          [`Bank Account #${i + 1} — Branch Name`, b.branch || b.branchName || '—'],
          [`Bank Account #${i + 1} — Opening Year`, b.openingYear || '—'],
          [`Bank Account #${i + 1} — I/w Return`, (b.iwReturn !== undefined && b.iwReturn !== '') ? String(b.iwReturn) : '—'],
          [`Bank Account #${i + 1} — O/w Return`, (b.owReturn !== undefined && b.owReturn !== '') ? String(b.owReturn) : '—'],
          [`Bank Account #${i + 1} — Average Bank Balance (ABB)`, (b.avgBalance !== undefined && b.avgBalance !== '') ? String(b.avgBalance) : (b.abb || '—')]
        ])
      : [['Bank Accounts', '—']]),
    [],
    ['6. EXISTING LOAN DETAILS'],
    ...(Array.isArray(a.existingLoans) && a.existingLoans.some(l => l && (l.institution || l.bankName || l.loanType || l.loanAmount))
      ? a.existingLoans.flatMap((l, i) => [
          [`Existing Loan #${i + 1}`, `${l.loanType || 'Loan'} — ${l.institution || l.bankName || '—'} | Loan Amt: ${l.loanAmount || '—'} | EMI: ${l.emi || '—'} | POS: ${l.outstandingAmount || l.pos || '—'}`]
        ])
      : [['Existing Loans', '—']]),
    [],
    ['7. REQUIRED DOCUMENTS LIST / REMARKS'],
    ...(() => {
      const docInfo = extractDocumentStatusInfo(a);
      if (!docInfo.items.length) return [['Documents Status', '—']];
      return [
        ['Documents Status Summary', `${docInfo.overallStatus} (Pending: ${docInfo.pendingCount}, Received: ${docInfo.receivedCount})`],
        ...docInfo.items.map((it, i) => [
          `Doc #${i + 1} [${it.status}] — ${it.category}`,
          `${it.applicant ? it.applicant + ' : ' : ''}${it.remark || '—'}${it.files ? ' (File: ' + it.files + ')' : ''}`
        ])
      ];
    })()
  ];
  const wsSummary = XLSX.utils.aoa_to_sheet(summaryAoa);
  wsSummary['!cols'] = [{ wch: 36 }, { wch: 60 }];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Application Details');

  // Sheet 3: Dedicated Required Documents Status (Pending / Received) table for this application
  const indivDocInfo = extractDocumentStatusInfo(a);
  if (indivDocInfo.items.length > 0) {
    const docHeaders = ['#', 'Application #', 'Applicant / Person', 'Category', 'Required Document / Remark Detail', 'Status (Pending / Received)', 'Uploaded File(s)'];
    const docRows = indivDocInfo.items.map((it, idx) => [
      idx + 1,
      a.appNo || a.app_no || '',
      it.applicant || applicantName || '',
      it.category || '',
      it.remark || '',
      it.status,
      it.files || ''
    ]);
    const wsDocs = XLSX.utils.aoa_to_sheet([docHeaders, ...docRows]);
    wsDocs['!cols'] = fitColumnWidths([docHeaders, ...docRows]);
    XLSX.utils.book_append_sheet(wb, wsDocs, 'Required Documents Status');
  }

  // Extra sheets (Bank Accounts, Existing Loans, Co-Borrowers) removed per user request

  // 6. Sheet 6: Data Manager Records (if linked)
  const appNoLower = (a.appNo || a.app_no || '').toLowerCase();
  const linkedDm = (dmRecords || []).filter(d => {
    const dAppId = String(d.appId || '').trim().toLowerCase();
    const dApplicant = String(d.applicant || '').trim().toLowerCase();
    return (dAppId && dAppId === appNoLower) || (applicantName && dApplicant === applicantName.toLowerCase());
  });
  if (linkedDm.length > 0) {
    const dmHeaders = [
      'Month', 'Entity', 'Connector', 'Applicant', 'Employer', 'Category',
      'Bank', 'RM Name', 'Product', 'Program', 'Credit Program', 'Login Date',
      'Applied Amount (₹)', 'Decision Date', 'Decision', 'Sanction Amount (₹)',
      'Disbursal Date', 'Disbursal Amount (₹)', 'LI', 'GI', 'PF', 'ROI (%)',
      'EMI (₹)', 'Tenure (Months)', 'PDC Amount (₹)', 'PDC Date', 'Queries',
      'Application #', 'NOI Date', 'Remark'
    ];
    const dmRowsData = linkedDm.map(d => [
      d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
      d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
      d.appliedAmount !== null && d.appliedAmount !== undefined && d.appliedAmount !== '' ? Number(d.appliedAmount) : '',
      d.decisionDate || '', d.decision || '',
      d.sanctionAmount !== null && d.sanctionAmount !== undefined && d.sanctionAmount !== '' ? Number(d.sanctionAmount) : '',
      d.disbDate || '',
      d.disbAmount !== null && d.disbAmount !== undefined && d.disbAmount !== '' ? Number(d.disbAmount) : '',
      d.li !== null && d.li !== undefined && d.li !== '' ? Number(d.li) : '',
      d.gi !== null && d.gi !== undefined && d.gi !== '' ? Number(d.gi) : '',
      d.pf !== null && d.pf !== undefined && d.pf !== '' ? Number(d.pf) : '',
      d.roi !== null && d.roi !== undefined && d.roi !== '' ? Number(d.roi) : '',
      d.emi !== null && d.emi !== undefined && d.emi !== '' ? Number(d.emi) : '',
      d.tenure !== null && d.tenure !== undefined && d.tenure !== '' ? Number(d.tenure) : '',
      d.pdcAmount !== null && d.pdcAmount !== undefined && d.pdcAmount !== '' ? Number(d.pdcAmount) : '',
      d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || ''
    ]);
    const wsDm = XLSX.utils.aoa_to_sheet([dmHeaders, ...dmRowsData]);
    wsDm['!cols'] = fitColumnWidths([dmHeaders, ...dmRowsData]);
    XLSX.utils.book_append_sheet(wb, wsDm, 'Data Manager Records');
  }

  return wb;
}

// ─── Separate Application Excel & Master Consolidated Excel Generator ──────────
async function syncAndSaveMasterExcelFile(appRecord = null) {
  try {
    const folder = await getSettingValue('exportFolder');
    if (!folder) return;

    try {
      await fs.promises.mkdir(folder, { recursive: true });
    } catch { }
    if (!fs.existsSync(folder)) return;

    // 1 & 2. Fetch all applications and DM records in parallel
    let applications = [];
    let dmRecords = [];
    if (pool) {
      const [appRes, dmRes] = await Promise.allSettled([
        pool.execute('SELECT * FROM applications ORDER BY id ASC'),
        pool.execute('SELECT * FROM dm_records ORDER BY id ASC')
      ]);
      if (appRes.status === 'fulfilled') {
        applications = (appRes.value[0] || []).map(rowToApp);
      } else {
        console.warn('[EXCEL] Applications fetch warning:', appRes.reason?.message);
      }
      if (dmRes.status === 'fulfilled') {
        dmRecords = (dmRes.value[0] || []).map(rowToDmRecord);
      } else {
        console.warn('[EXCEL] DM records fetch warning:', dmRes.reason?.message);
      }
    }
    if (!applications.length && typeof memoryApplications !== 'undefined' && Array.isArray(memoryApplications) && memoryApplications.length) {
      applications = memoryApplications;
    }
    if (!applications.length && appRecord) {
      applications = [appRecord];
    }
    if (!dmRecords.length && typeof memoryDmRecords !== 'undefined' && Array.isArray(memoryDmRecords) && memoryDmRecords.length) {
      dmRecords = memoryDmRecords;
    }

    // 3. GENERATE SEPARATE EXCEL WORKBOOK (incremental when single appRecord is passed)
    const validAppFiles = new Set(['skyfinserv_all_applications.xlsx']);
    const targetAppNo = appRecord ? String(appRecord.appNo || appRecord.app_no || '').trim().toLowerCase() : null;
    for (const a of (applications || [])) {
      const safeAppNo = (a.appNo || a.app_no || 'APP_' + Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!safeAppNo) continue;
      validAppFiles.add(`${safeAppNo}.xlsx`.toLowerCase());

      // When triggered by a single application save/update, only regenerate that application's workbook
      if (targetAppNo && String(a.appNo || a.app_no || '').trim().toLowerCase() !== targetAppNo) {
        continue;
      }

      // Build & Save dedicated separate Excel workbook asynchronously
      try {
        const appWb = buildApplicationWorkbook(a, dmRecords);
        const appExcelFile = path.join(folder, `${safeAppNo}.xlsx`);
        const appBuf = XLSX.write(appWb, { type: 'buffer', bookType: 'xlsx' });
        await fs.promises.writeFile(appExcelFile, appBuf);
        console.log(`[EXCEL] Generated separate application Excel: ${appExcelFile}`);
      } catch (indivErr) {
        if (indivErr.code === 'EBUSY') {
          console.warn(`[EXCEL] Application file ${safeAppNo}.xlsx is currently open in Excel; skipping.`);
        } else {
          console.warn(`[EXCEL] Could not save ${safeAppNo}.xlsx:`, indivErr.message);
        }
      }
    }

    // 4. Generate & Save Consolidated Master Excel file (with auto-fitted column widths!)
    const wb = XLSX.utils.book_new();

    // Sheet 1: MIS Flat Record
    const misRows = (applications || []).map(applicationToMisRow);
    const wsMis = XLSX.utils.aoa_to_sheet([MIS_HEADERS, ...misRows]);
    wsMis['!cols'] = fitColumnWidths([MIS_HEADERS, ...misRows]);
    XLSX.utils.book_append_sheet(wb, wsMis, 'MIS Flat Record');

    // Sheet 2: Data Manager Records
    const dmHeaders = [
      'Month', 'Entity', 'Connector', 'Applicant', 'Employer', 'Category',
      'Bank', 'RM Name', 'Product', 'Program', 'Credit Program', 'Login Date',
      'Applied Amount (₹)', 'Decision Date', 'Decision', 'Sanction Amount (₹)',
      'Disbursal Date', 'Disbursal Amount (₹)', 'LI', 'GI', 'PF', 'ROI (%)',
      'EMI (₹)', 'Tenure (Months)', 'PDC Amount (₹)', 'PDC Date', 'Queries',
      'Application #', 'NOI Date', 'Remark'
    ];
    const dmRowsData = (dmRecords || []).map(d => [
      d.month || '', d.entity || '', d.connector || '', d.applicant || '', d.employer || '', d.category || '',
      d.bank || '', d.rmName || '', d.product || '', d.program || '', d.creditProgram || '', d.loginDate || '',
      d.appliedAmount !== null && d.appliedAmount !== undefined && d.appliedAmount !== '' ? Number(d.appliedAmount) : '',
      d.decisionDate || '', d.decision || '',
      d.sanctionAmount !== null && d.sanctionAmount !== undefined && d.sanctionAmount !== '' ? Number(d.sanctionAmount) : '',
      d.disbDate || '',
      d.disbAmount !== null && d.disbAmount !== undefined && d.disbAmount !== '' ? Number(d.disbAmount) : '',
      d.li !== null && d.li !== undefined && d.li !== '' ? Number(d.li) : '',
      d.gi !== null && d.gi !== undefined && d.gi !== '' ? Number(d.gi) : '',
      d.pf !== null && d.pf !== undefined && d.pf !== '' ? Number(d.pf) : '',
      d.roi !== null && d.roi !== undefined && d.roi !== '' ? Number(d.roi) : '',
      d.emi !== null && d.emi !== undefined && d.emi !== '' ? Number(d.emi) : '',
      d.tenure !== null && d.tenure !== undefined && d.tenure !== '' ? Number(d.tenure) : '',
      d.pdcAmount !== null && d.pdcAmount !== undefined && d.pdcAmount !== '' ? Number(d.pdcAmount) : '',
      d.pdcDate || '', d.queries || '', d.appId || '', d.noiDate || '', d.remark || ''
    ]);
    const wsDm = XLSX.utils.aoa_to_sheet([dmHeaders, ...dmRowsData]);
    wsDm['!cols'] = fitColumnWidths([dmHeaders, ...dmRowsData]);
    XLSX.utils.book_append_sheet(wb, wsDm, 'Data Manager Records');

    // Sheet 3: Required Documents Status (Pending / Received across all applications)
    const masterDocHeaders = ['Application #', 'Primary Applicant', 'Row #', 'Applicant / Person', 'Category', 'Required Document / Remark Detail', 'Status (Pending / Received)', 'Uploaded File(s)'];
    const masterDocRows = [];
    for (const a of (applications || [])) {
      const appNoVal = a.appNo || a.app_no || '';
      const primaryName = [a.firstName, a.middleName, a.lastName].filter(Boolean).join(' ').trim();
      const docInfo = extractDocumentStatusInfo(a);
      docInfo.items.forEach((it, idx) => {
        masterDocRows.push([
          appNoVal,
          primaryName,
          idx + 1,
          it.applicant || primaryName || '',
          it.category || '',
          it.remark || '',
          it.status,
          it.files || ''
        ]);
      });
    }
    const wsMasterDocs = XLSX.utils.aoa_to_sheet([masterDocHeaders, ...masterDocRows]);
    wsMasterDocs['!cols'] = fitColumnWidths([masterDocHeaders, ...masterDocRows]);
    XLSX.utils.book_append_sheet(wb, wsMasterDocs, 'Required Documents Status');

    // Extra sheets (Bank Accounts, Existing Loans, Co-Borrowers) removed per user request

    // Write Master Excel file asynchronously
    const masterExcelFile = path.join(folder, 'SkyFinserv_All_Applications.xlsx');
    try {
      const masterBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      await fs.promises.writeFile(masterExcelFile, masterBuf);
      console.log(`[EXCEL] Successfully updated consolidated master file: ${masterExcelFile}`);
    } catch (mErr) {
      if (mErr.code === 'EBUSY') {
        console.warn(`[EXCEL] Master file ${path.basename(masterExcelFile)} is currently open in Excel; individual application files were successfully updated.`);
      } else {
        console.warn('[EXCEL] Master file write warning:', mErr.message);
      }
    }

    // 5. Clean up redundant application files and old legacy pattern files (only during full sync)
    if (!targetAppNo) {
      try {
        const existingFiles = await fs.promises.readdir(folder);
        for (const f of existingFiles) {
          const lower = f.toLowerCase();
          if (validAppFiles.has(lower) || lower.startsWith('skyfinserv_financial_cam_') || lower === 'app_settings.json') continue;
          if (lower.endsWith('.json') && lower !== 'app_settings.json') {
            try {
              await fs.promises.unlink(path.join(folder, f));
              console.log(`[CLEANUP] Deleted redundant JSON file: ${f}`);
            } catch {}
          } else if (lower.startsWith('skyfinserv_master_application_')) {
            try {
              await fs.promises.unlink(path.join(folder, f));
              console.log(`[CLEANUP] Deleted old legacy pattern file: ${f}`);
            } catch {}
          }
        }
      } catch (cleanErr) {
        console.warn('[CLEANUP] Directory cleanup warning:', cleanErr.message);
      }
    }
  } catch (err) {
    console.warn('[EXCEL] Master archive error:', err.message);
  }
}

// Backwards-compatible alias so existing call sites continue to work
async function autoArchiveApplicationToFolder(appRecord) {
  return await syncAndSaveMasterExcelFile(appRecord);
}

async function autoArchiveDatasheetToFolder(datasheet, applicationId) {
  try {
    const folder = await getSettingValue('exportFolder');
    if (!folder) return;
    if (!fs.existsSync(folder)) {
      await fs.promises.mkdir(folder, { recursive: true });
    }

    const safeAppId = String(applicationId || (datasheet && datasheet.selectedAppId) || 'CAM').trim().replace(/[^a-zA-Z0-9_-]/g, '_');

    // Generate Excel file (.xlsx)
    const wb = XLSX.utils.book_new();

    // 1. Executive Summary Sheet
    const deal = (datasheet && datasheet.dealSummary) || {};
    const propTotals = (datasheet && Array.isArray(datasheet.properties)) ? datasheet.properties.reduce((acc, p) => {
      const la = Number(p.landArea) || 0, lr = Number(p.landRate) || 0;
      const ba = Number(p.builtArea) || 0, br = Number(p.builtRate) || 0;
      const mv = (la * lr) + (ba * br);
      const rawLtv = Number(p.ltv);
      const ltv = rawLtv > 1 ? rawLtv : (rawLtv > 0 ? rawLtv * 100 : 70);
      acc.mv += mv;
      acc.elig += Math.round(mv * (ltv / 100));
      return acc;
    }, { mv: 0, elig: 0 }) : { mv: 0, elig: 0 };

    const loanTotals = (datasheet && Array.isArray(datasheet.loans)) ? datasheet.loans.reduce((acc, l) => {
      const isObl = String(l.obligation || '').toLowerCase() === 'yes';
      const isBt = String(l.bt || '').toLowerCase() === 'yes';
      const emi = Number(l.emi) || 0;
      const pos = Number(l.outstanding) || 0;
      acc.pos += pos;
      if (isObl) acc.emiObl += emi;
      if (isBt) { acc.btEmi += emi; acc.btAmt += pos; }
      return acc;
    }, { pos: 0, emiObl: 0, btEmi: 0, btAmt: 0 }) : { pos: 0, emiObl: 0, btEmi: 0, btAmt: 0 };

    const summaryData = [
      { 'Metric': 'Linked Application ID', 'Value': applicationId || (datasheet && datasheet.selectedAppId) || 'N/A' },
      { 'Metric': 'Total Assessed Collateral Market Value (₹)', 'Value': propTotals.mv },
      { 'Metric': 'Collateral Loan Eligibility (₹)', 'Value': propTotals.elig },
      { 'Metric': 'Total Outstanding Existing POS (₹)', 'Value': loanTotals.pos },
      { 'Metric': 'Total BT Takeover Amount (₹)', 'Value': loanTotals.btAmt },
      { 'Metric': 'Current Monthly EMI Obligation (₹)', 'Value': loanTotals.emiObl },
      { 'Metric': 'Proposed ROI (%)', 'Value': Number(deal.offeredConsolidatedRoi) || 8.15 },
      { 'Metric': 'Proposed Tenure (Months)', 'Value': Number(deal.offeredConsolidatedTenureMonths) || 180 }
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryData), 'Executive Summary');

    // 2. Existing Loans Sheet
    if (datasheet && Array.isArray(datasheet.loans) && datasheet.loans.length > 0) {
      const loanRows = datasheet.loans.map((l, i) => ({
        'Sr': i + 1,
        'Belongs To': l.loanBelongsTo || '',
        'Bank / Provider': l.loanProvider || '',
        'Facility Type': l.type || '',
        'Sanction Amount (₹)': Number(l.amount) || 0,
        'Tenure (M)': l.tenure || '',
        'EMI (₹)': Number(l.emi) || 0,
        'Outstanding POS (₹)': Number(l.outstanding) || 0,
        'Is Obligation?': l.obligation || 'No',
        'Is BT Takeover?': l.bt || 'No'
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(loanRows), 'Existing Loans');
    }

    // 3. Property & Collateral Sheet
    if (datasheet && Array.isArray(datasheet.properties) && datasheet.properties.length > 0) {
      const propRows = datasheet.properties.map((p, i) => {
        const la = Number(p.landArea) || 0, lr = Number(p.landRate) || 0;
        const ba = Number(p.builtArea) || 0, br = Number(p.builtRate) || 0;
        const mv = (la * lr) + (ba * br);
        const rawLtv = Number(p.ltv);
        const ltv = rawLtv > 1 ? Math.round(rawLtv) : (rawLtv > 0 ? Math.round(rawLtv * 100) : 70);
        return {
          'Sr': i + 1,
          'Property Description': p.desc || '',
          'Land Area (sq.ft)': la,
          'Land Rate (₹)': lr,
          'Built-up Area (sq.ft)': ba,
          'Construction Rate (₹)': br,
          'Market Value (₹)': mv,
          'LTV (%)': ltv,
          'Eligible Loan (₹)': Math.round(mv * (ltv / 100))
        };
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(propRows), 'Property & Collateral');
    }

    // 4. Entities Financial Performance Sheet
    if (datasheet && Array.isArray(datasheet.entities) && datasheet.entities.length > 0) {
      const entRows = [];
      datasheet.entities.forEach(ent => {
        if (Array.isArray(ent.years)) {
          ent.years.forEach(yr => {
            entRows.push({
              'Entity / Applicant': ent.name || ent.role || '',
              'Role': ent.role || '',
              'Financial Period': yr.date || '',
              'Turnover / Gross Receipts (₹)': Number(yr.turnover) || 0,
              'Net Profit / Income (₹)': Number(yr.netIncome) || 0,
              'Depreciation (₹)': Number(yr.depreciation) || 0,
              'Interest (₹)': Number(yr.interest) || 0,
              'Rent (₹)': Number(yr.rent) || 0,
              'Tax Paid (₹)': Number(yr.taxPaid) || 0
            });
          });
        }
      });
      if (entRows.length > 0) {
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(entRows), 'Entity Financials');
      }
    }

    // 5. BT Benefit Analysis Sheet
    if (datasheet && Array.isArray(datasheet.btAnalysis) && datasheet.btAnalysis.length > 0) {
      const btRows = datasheet.btAnalysis.map(b => ({
        'Bank': b.bank || '',
        'Principal (₹)': Number(b.principal) || 0,
        'Ex ROI (%)': Number(b.existingRoi) || 0,
        'Ex EMI (₹)': Number(b.existingEmi) || 0,
        'Tenure (M)': Number(b.pendingTenure) || 0,
        'Ex Total Pay (₹)': Number(b.totalPayExisting) || 0,
        'Ex Total Interest (₹)': Number(b.interestExisting) || 0,
        'FC Charges (₹)': Number(b.fcCharges) || 0,
        'Offered ROI (%)': Number(b.offeredRoi) || 0,
        'Offered EMI (₹)': Number(b.offeredEmi) || 0,
        'Offered Total Pay (₹)': Number(b.totalPayOffered) || 0,
        'Offered Interest (₹)': Number(b.interestOffered) || 0,
        'PF Charges (₹)': Number(b.pfStampCharges) || 0,
        'Customer Net Benefit (₹)': Number(b.netBenefit) || 0
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(btRows), 'BT Benefit Analysis');
    }

    // 6. Underwriting & Eligibility Matrix
    if (datasheet && Array.isArray(datasheet.underwritingModels) && datasheet.underwritingModels.length > 0) {
      const uwRows = datasheet.underwritingModels.map(m => ({
        'Program / Model': m.name || '',
        'FOIR': m.foir !== undefined ? m.foir : '-',
        'LTV': m.ltv !== undefined ? m.ltv : '-',
        'Max Monthly EMI (₹)': m.maxMonthlyEmi !== undefined ? m.maxMonthlyEmi : '-',
        'Loan Eligibility (₹)': Number(m.eligibleLoan) || 0,
        'Mathematical Logic': m.logic || ''
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(uwRows), 'Underwriting Matrix');
    }

    // 7. Banking Details (with I/w Return, O/w Return & ABB)
    if (datasheet && Array.isArray(datasheet.bankingDetails) && datasheet.bankingDetails.length > 0) {
      const abbCols = (Array.isArray(datasheet.abbColumns) && datasheet.abbColumns.length > 0)
        ? datasheet.abbColumns
        : [{ key: 'abb', label: 'Average Bank Balance (ABB)' }];
      const bankRows = datasheet.bankingDetails.map((b, idx) => {
        const row = {
          'Sr': idx + 1,
          'Account Holder Name': b.accountHolder || '',
          'Bank Name': b.bankName || '',
          'Type of account': b.accountType || '',
          'Start Date': b.startDate || '',
          'End Date': b.endDate || '',
          'I/w Return': (b.iwReturn !== undefined && b.iwReturn !== '') ? (Number(b.iwReturn) || b.iwReturn) : '',
          'O/w Return': (b.owReturn !== undefined && b.owReturn !== '') ? (Number(b.owReturn) || b.owReturn) : ''
        };
        abbCols.forEach(c => {
          const val = b[c.key] !== undefined && b[c.key] !== '' ? b[c.key] : (c.key === 'abb' ? (b.abb || '') : '');
          row[c.label] = val !== '' ? (Number(String(val).replace(/,/g, '')) || val) : '';
        });
        return row;
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(bankRows), 'Banking Details');
    }

    // Write Excel Files (serialize once, write both concurrently)
    const excelBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const excelFile = path.join(folder, `SkyFinserv_Financial_CAM_${safeAppId}.xlsx`);
    const latestExcelFile = path.join(folder, 'SkyFinserv_Financial_CAM_Latest.xlsx');
    await Promise.all([
      fs.promises.writeFile(excelFile, excelBuf),
      fs.promises.writeFile(latestExcelFile, excelBuf)
    ]);
  } catch (err) {
    console.warn('Datasheet auto-archive warning:', err.message);
  }
}

// ─── Serve the HTML app for all GET requests ──────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(LIVE_WEB_ROOT, 'skyfinserv-app.html'));
});

function getLocalIpAddress() {
  const interfaces = os.networkInterfaces();
  for (const devName in interfaces) {
    const iface = interfaces[devName];
    for (let i = 0; i < iface.length; i++) {
      const alias = iface[i];
      if (alias.family === 'IPv4' && !alias.internal) {
        return alias.address;
      }
    }
  }
  return 'localhost';
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
async function startServer(targetPort = PORT) {
  await setupDatabase();
  initNoSqlStoreOnBoot();
  const started = await new Promise((resolve, reject) => {
    const tryListen = (p) => {
      const server = app.listen(p, '0.0.0.0', () => {
        const actualPort = server.address().port;
        const lanIp = getLocalIpAddress();
        console.log(`\n🚀 SkyFinserv Local Office Cloud active!`);
        console.log(`📌 On this Host PC:       http://localhost:${actualPort}`);
        console.log(`🌐 On Other Office PCs:   http://${lanIp}:${actualPort}`);
        console.log(`🔑 Admin Login:           username=admin  password=admin123\n`);
        resolve({ server, port: actualPort });
      });
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && p !== 0) {
          console.warn(`⚠️ Port ${p} is in use, auto-assigning available port...`);
          tryListen(0);
        } else {
          reject(err);
        }
      });
    };
    tryListen(targetPort);
  });

  // Run initial disk/Excel + Local NoSQL mirror sync in the background so server & Electron UI boot immediately
  setImmediate(async () => {
    try {
      await autoSyncDiskApplicationsToDb();
      await syncAndSaveMasterExcelFile();
      await syncMysqlToNoSql();
    } catch (syncErr) {
      console.warn('[BOOT] Initial Excel/NoSQL sync warning:', syncErr.message);
    }
  });

  return started;
}

if (require.main === module) {
  startServer().catch(e => {
    console.error('❌ Startup failed:', e.message);
    process.exit(1);
  });
}

module.exports = { app, startServer, setupDatabase, syncAndSaveMasterExcelFile, buildApplicationWorkbook };

