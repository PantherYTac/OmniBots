/**
 * Persistent Database Session Store for express-session
 * Fast in-memory L1 cache backed by SQLite WAL / MySQL / PostgreSQL / Local Store
 * Prevents event-loop blocking or SQLITE_BUSY hangs on LiteSpeed/concurrent requests
 */

const session = require('express-session');
const { db } = require('../../shared');

class DatabaseSessionStore extends session.Store {
  constructor() {
    super();
    this.cache = new Map();
    this.maxCacheEntries = 500;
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
          db.sessions.destroy(sid).catch(() => {});
          return callback(null, null);
        }
        return callback(null, cached.data);
      }

      const record = await db.sessions.get(sid);
      if (!record) return callback(null, null);

      const expMs = record.expires ? new Date(record.expires).getTime() : 0;
      if (expMs && expMs <= Date.now()) {
        await db.sessions.destroy(sid).catch(() => {});
        return callback(null, null);
      }

      this._cacheSet(sid, record.data, expMs);
      return callback(null, record.data);
    } catch (err) {
      return callback(null, null);
    }
  }

  async set(sid, sess, callback) {
    try {
      const maxAge = sess.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000;
      const expiresMs = Date.now() + maxAge;
      this._cacheSet(sid, sess, expiresMs);
      await db.sessions.set(sid, sess, new Date(expiresMs));
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(null);
    }
  }

  async destroy(sid, callback) {
    try {
      this.cache.delete(sid);
      await db.sessions.destroy(sid);
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(null);
    }
  }

  async touch(sid, sess, callback) {
    return this.set(sid, sess, callback);
  }
}

module.exports = DatabaseSessionStore;
