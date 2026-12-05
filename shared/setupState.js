/**
 * OmniBots First-Time Setup State & Persistence Engine (/shared/setupState.js)
 * Tracks initialization in /data/setup.json, builds/masks DB URLs,
 * and handles automatic ENV-based provisioning for Docker/PaaS deployments.
 */

const fs = require('fs');
const path = require('path');
const { encrypt, decrypt, updateConfig } = require('./config');

const rootDir = path.resolve(__dirname, '..');

function getSetupDataDir() {
  const dir = process.env.DATA_DIR || path.join(rootDir, 'data');
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
  return dir;
}

function getSetupFilePath() {
  return path.join(getSetupDataDir(), 'setup.json');
}

function getDefaultSqlitePath() {
  return path.join(getSetupDataDir(), 'omnibots.db');
}

function readSetupFile() {
  const filePath = getSetupFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSetupFile(payload) {
  const filePath = getSetupFilePath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return payload;
}

/**
 * Construct a normalized database URL from wizard fields
 */
function buildDatabaseUrl(opts = {}) {
  const driver = (opts.driver || 'sqlite').toLowerCase();
  if (driver === 'sqlite' || driver === 'local') {
    const sqliteFile = opts.sqlitePath || getDefaultSqlitePath();
    return `sqlite:${sqliteFile}`;
  }

  const mode = opts.connectionMode === 'fields' ? 'fields' : 'uri';
  if (mode === 'uri') {
    return String(opts.connectionUri || '').trim();
  }

  const host = String(opts.host || '127.0.0.1').trim();
  const defaultPort = driver === 'mysql' ? '3306' : '5432';
  const port = String(opts.port || defaultPort).trim();
  const database = String(opts.database || 'omnibots').trim();
  const user = encodeURIComponent(String(opts.user || '').trim());
  const password = encodeURIComponent(String(opts.password || ''));
  const scheme = driver === 'mysql' ? 'mysql' : 'postgresql';
  const auth = password ? `${user}:${password}` : user;
  return `${scheme}://${auth}@${host}:${port}/${encodeURIComponent(database)}`;
}

/**
 * Mask password inside a DB URI for safe UI display
 */
function maskDatabaseUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  if (urlStr.startsWith('sqlite:')) return urlStr;
  return urlStr.replace(/:\/\/([^:@/]+):([^@/]+)@/, '://$1:••••••••@');
}

/**
 * Resolve configured DATABASE_URL (ENV takes priority over setup.json)
 */
function getConfiguredDatabaseUrl() {
  const envUrl = (process.env.DATABASE_URL || '').trim();
  if (envUrl) return envUrl;
  const setup = readSetupFile();
  if (setup?.database?.urlEncrypted) {
    const decrypted = decrypt(setup.database.urlEncrypted);
    if (decrypted) return decrypted;
  }
  if (setup?.database?.driver === 'sqlite') {
    return `sqlite:${setup.database.sqlitePath || getDefaultSqlitePath()}`;
  }
  return '';
}

function hasEnvAdminOverride() {
  const envUser = (process.env.ADMIN_USERNAME || '').trim();
  const envPass = process.env.ADMIN_PASSWORD;
  const envHash = (process.env.ADMIN_PASSWORD_HASH || '').trim();
  if (!envUser) return false;
  if (envHash) return true;
  if (envPass && envPass !== 'change_this_master_password_immediately') return true;
  return false;
}

function isSetupCompletedSync() {
  const setup = readSetupFile();
  if (setup && setup.setupCompleted === true) return true;
  if (hasEnvAdminOverride()) return true;
  return false;
}

function getPanelName() {
  const setup = readSetupFile();
  if (setup && setup.panelName && String(setup.panelName).trim()) {
    return String(setup.panelName).trim();
  }
  const { config } = require('./config');
  return config.APP_NAME || 'OmniBots';
}

function getPublicSetupMeta() {
  const setup = readSetupFile();
  const envUrl = (process.env.DATABASE_URL || '').trim();
  let dbUrlDisplay = envUrl || '';
  if (!dbUrlDisplay && setup?.database?.urlEncrypted) {
    dbUrlDisplay = decrypt(setup.database.urlEncrypted) || '';
  }
  return {
    setupCompleted: isSetupCompletedSync(),
    panelName: getPanelName(),
    createdBy: setup?.createdBy || null,
    completedAt: setup?.completedAt || null,
    database: {
      driver: setup?.database?.driver || (envUrl ? 'external' : 'sqlite'),
      sqlitePath: setup?.database?.sqlitePath || getDefaultSqlitePath(),
      maskedUrl: maskDatabaseUrl(dbUrlDisplay || `sqlite:${getDefaultSqlitePath()}`)
    }
  };
}

/**
 * Persist completed setup configuration to /data/setup.json (and optionally .env if writable)
 */
function markSetupCompleted({ username, panelName = 'OmniBots', databaseUrl = '', driver = 'sqlite' }) {
  const cleanPanel = (panelName || 'OmniBots').trim() || 'OmniBots';
  const cleanDriver = (driver || 'sqlite').toLowerCase();
  const sqlitePath = getDefaultSqlitePath();
  const effectiveUrl = cleanDriver === 'sqlite' ? `sqlite:${sqlitePath}` : databaseUrl;

  const doc = {
    setupCompleted: true,
    panelName: cleanPanel,
    createdBy: (username || 'admin').trim().toLowerCase(),
    completedAt: new Date().toISOString(),
    database: {
      driver: cleanDriver,
      sqlitePath: cleanDriver === 'sqlite' ? sqlitePath : null,
      urlEncrypted: effectiveUrl ? encrypt(effectiveUrl) : null
    }
  };

  writeSetupFile(doc);
  updateConfig({ APP_NAME: cleanPanel });

  // Update process environment cleanly for current runtime
  if (effectiveUrl && !process.env.DATABASE_URL) {
    process.env.DATABASE_URL = effectiveUrl;
  }

  // Optionally persist DATABASE_URL into .env if writable and external DB was chosen
  if (cleanDriver !== 'sqlite' && effectiveUrl) {
    try {
      const envPath = path.join(rootDir, '.env');
      let envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
      if (/^DATABASE_URL=/m.test(envText)) {
        envText = envText.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${effectiveUrl}`);
      } else {
        envText += `${envText && !envText.endsWith('\n') ? '\n' : ''}DATABASE_URL=${effectiveUrl}\n`;
      }
      fs.writeFileSync(envPath, envText, 'utf8');
    } catch {
      // Non-fatal on read-only containers
    }
  }

  return doc;
}

module.exports = {
  getSetupDataDir,
  getSetupFilePath,
  getDefaultSqlitePath,
  readSetupFile,
  writeSetupFile,
  buildDatabaseUrl,
  maskDatabaseUrl,
  getConfiguredDatabaseUrl,
  hasEnvAdminOverride,
  isSetupCompletedSync,
  getPanelName,
  getPublicSetupMeta,
  markSetupCompleted
};
