/**
 * Persistent Database + Disk-Backed Session Store for express-session
 * Fast L1 cache + DB persistence (SQLite WAL / MySQL / PostgreSQL)
 * + atomic persistent file mirror outside the Git build folder so restarts,
 * cold starts, or transient DB blips never randomly log out administrators.
 */

const fs = require('fs');
const path = require('path');
const session = require('express-session');
const { db } = require('../../shared');
const { getPersistentStateDir } = require('../../shared/config');
const logger = require('../../shared/utils/logger');

class DatabaseSessionStore extends session.Store {
  constructor() {
    super();
    this.cache = new Map();
    this.maxCacheEntries = 500;
    this.sessionsFile = path.join(getPersistentStateDir(), 'sessions.json');
    this.fileLoaded = false;
    this.fileStore = {};
    this._loadFileStore();
  }

  _loadFileStore() {
    if (this.fileLoaded) return;
    this.fileLoaded = true;
    try {
      if (fs.existsSync(this.sessionsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const now = Date.now();
          for (const [sid, entry] of Object.entries(parsed)) {
            if (!entry || !entry.data) continue;
            const expMs = entry.expires ? new Date(entry.expires).getTime() : 0;
            if (!expMs || expMs > now) {
              this.fileStore[sid] = entry;
            }
          }
        }
      }
    } catch (err) {
      logger.warn(`Could not read persistent sessions.json: ${err.message}`, 'SESSION_STORE');
      this.fileStore = {};
    }
  }

  _flushFileStore() {
    try {
      const dir = path.dirname(this.sessionsFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const now = Date.now();
      for (const [sid, entry] of Object.entries(this.fileStore)) {
        const expMs = entry?.expires ? new Date(entry.expires).getTime() : 0;
        if (expMs && expMs <= now) delete this.fileStore[sid];
      }
      const tmpPath = `${this.sessionsFile}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.fileStore), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.sessionsFile);
    } catch (err) {
      logger.warn(`Could not persist sessions.json: ${err.message}`, 'SESSION_STORE');
    }
  }

  _cacheSet(sid, data, expiresMs) {
    if (this.cache.size >= this.maxCacheEntries && !this.cache.has(sid)) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(sid, { data, expiresMs });
  }

  async get(sid, callback) {
    try {
      const cached = this.cache.get(sid);
      if (cached) {
        if (cached.expiresMs && cached.expiresMs <= Date.now()) {
          this.cache.delete(sid);
          delete this.fileStore[sid];
          this._flushFileStore();
          db.sessions.destroy(sid).catch(() => {});
          return callback(null, null);
        }
        return callback(null, cached.data);
      }

      let record = null;
      try {
        record = await db.sessions.get(sid);
      } catch (err) {
        logger.warn(`DB session read failed for sid=${String(sid).slice(0, 8)}... (${err.message}); falling back to persistent sessions.json`, 'SESSION_STORE');
      }

      if (!record) {
        const fileEntry = this.fileStore[sid];
        if (fileEntry) record = fileEntry;
      }

      if (!record || !record.data) return callback(null, null);

      const expMs = record.expires ? new Date(record.expires).getTime() : 0;
      if (expMs && expMs <= Date.now()) {
        this.cache.delete(sid);
        delete this.fileStore[sid];
        this._flushFileStore();
        db.sessions.destroy(sid).catch(() => {});
        return callback(null, null);
      }

      this._cacheSet(sid, record.data, expMs);
      return callback(null, record.data);
    } catch (err) {
      logger.warn(`Session store get error: ${err.message}`, 'SESSION_STORE');
      return callback(null, null);
    }
  }

  async set(sid, sess, callback) {
    try {
      const maxAge = sess.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000;
      const expiresMs = Date.now() + maxAge;
      const expiresIso = new Date(expiresMs).toISOString();
      this._cacheSet(sid, sess, expiresMs);
      this.fileStore[sid] = { sid, data: sess, expires: expiresIso, updatedAt: Date.now() };
      this._flushFileStore();
      try {
        await db.sessions.set(sid, sess, new Date(expiresMs));
      } catch (dbErr) {
        logger.warn(`DB session write failed (${dbErr.message}); session safely persisted to sessions.json`, 'SESSION_STORE');
      }
      if (callback) callback(null);
    } catch (err) {
      logger.warn(`Session store set error: ${err.message}`, 'SESSION_STORE');
      if (callback) callback(err);
    }
  }

  async destroy(sid, callback) {
    try {
      this.cache.delete(sid);
      delete this.fileStore[sid];
      this._flushFileStore();
      await db.sessions.destroy(sid).catch((dbErr) => {
        logger.warn(`DB session destroy warning: ${dbErr.message}`, 'SESSION_STORE');
      });
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  async touch(sid, sess, callback) {
    return this.set(sid, sess, callback);
  }
}

module.exports = DatabaseSessionStore;
