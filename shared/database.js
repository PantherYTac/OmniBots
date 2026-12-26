/**
 * Unified Multi-Adapter Shared Database Layer
 * Supports:
 *  1. MongoDB (via Mongoose)
 *  2. PostgreSQL / Supabase (via pg Pool + JSONB storage)
 *  3. Local High-Performance Atomic JSON Store (Zero-config instant local fallback)
 */

const fs = require('fs');
const path = require('path');
const logger = require('./utils/logger');
const {
  createDefaultLegalDocuments,
  getDefaultPrivacyPolicy,
  getDefaultTermsOfService
} = require('./utils/legalTemplates');

let dbDriver = 'local'; // 'mongodb' | 'postgres' | 'mysql' | 'sqlite' | 'local'
let pgPool = null;
let mysqlPool = null;
let sqliteDb = null;
let mongooseClient = null;

// Single persistent data resolution outside Git build directory (shared with db-config.json & omnibots.db)
const rootDir = path.resolve(__dirname, '..');
const setupStateRef = require('./setupState');
const dataDir = setupStateRef.getPersistentDataDir();
const localStorePath = path.join(dataDir, 'store.json');
const backupStorePath = path.join(dataDir, 'store.backup.json');
const seedStorePath = path.join(rootDir, 'store.seed.json');
const altSeedStorePath = path.join(dataDir, 'store.seed.json');

// In-memory cache for local JSON store
let memoryStore = {
  guildSettings: {},
  infractions: [],
  stickyRoles: {},
  userLevels: {},
  economy: {},
  shopItems: [],
  tickets: [],
  customCommands: [],
  suggestions: [],
  giveaways: [],
  starboard: {},
  auditLogs: [],
  sessions: {},
  botSettings: null,
  invites: {},
  inviteMembers: {},
  legalDocuments: null,
  adminUsers: {},
  managedBots: {},
  commandsConfig: {},
  modCases: [],
  ticketPanels: {},
  ticketCategories: {},
  applicationForms: {},
  applicationSubmissions: [],
  oauthConfig: null,
  staffConfig: {},
  guildStaffHierarchy: {},
  staffLeaves: [],
  staffShifts: [],
  staffActions: [],
  probationConfig: {},
  probationState: {},
  probationQueue: [],
  socialAlerts: [],
  logConfigs: {}
};

// Ensure persistent data directory exists
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Resilient load sequence strictly from persistent data dir (never split-brain into shared/data)
let loadedFromDisk = false;
const storeCandidates = (process.env.PERSISTENT_DATA_DIR || process.env.DATA_DIR)
  ? [localStorePath, backupStorePath]
  : [
      localStorePath,
      backupStorePath,
      altSeedStorePath,
      seedStorePath
    ];

for (const candidate of storeCandidates) {
  if (fs.existsSync(candidate)) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        memoryStore = { ...memoryStore, ...parsed };
        loadedFromDisk = true;
        logger.info(`Loaded persistent database from: ${candidate}`, 'DATABASE');
        break;
      }
    } catch (err) {
      logger.warn(`Could not parse ${candidate}: ${err.message}`, 'DATABASE');
    }
  }
}

if (!loadedFromDisk) {
  logger.info('Initialized fresh database store.', 'DATABASE');
}

/**
 * Persist memory store to disk atomically (used strictly when dbDriver === 'local')
 */
function saveLocalStore() {
  if (dbDriver !== 'local') return;
  try {
    const serialized = JSON.stringify(memoryStore, null, 2);
    const tempPath = `${localStorePath}.tmp`;
    fs.writeFileSync(tempPath, serialized, 'utf8');
    fs.renameSync(tempPath, localStorePath);

    try {
      fs.writeFileSync(backupStorePath, serialized, 'utf8');
    } catch {}
  } catch (err) {
    logger.error('Failed to write local store.json', err, 'DATABASE');
  }
}

/**
 * Default Global Bot Presence Settings Factory
 */
function createDefaultBotSettings() {
  return {
    status: 'online',
    rotationEnabled: false,
    rotationIntervalSeconds: 30,
    activities: [
      {
        type: 'CUSTOM',
        text: 'Protecting {servers} servers with {users} users',
        url: ''
      }
    ],
    updatedAt: Date.now()
  };
}

/**
 * Default Guild Settings Factory
 */
function createDefaultGuildSettings(guildId) {
  return {
    guildId,
    is_premium: false,
    prefix: '!',
    language: 'en',
    embedColor: '#5865F2',
    modules: {
      moderation: true,
      automod: true,
      logging: true,
      reactionRoles: true,
      tickets: true,
      leveling: true,
      economy: true,
      starboard: true,
      suggestions: true,
      giveaways: true,
      tempVoice: true,
      counting: true,
      birthdays: true,
      inviteTracker: true,
      applications: true,
      farewell: true,
      staff: true,
      probation: true
    },
    automod: {
      antiInvites: true,
      antiLinks: false,
      antiSpam: true,
      antiMassMentions: true,
      mentionThreshold: 5,
      antiEmojiSpam: true,
      emojiThreshold: 8,
      bannedWords: ['discord.gg/hacked', 'free-nitro', 'grabify', 'iplogger'],
      ignoredChannels: [],
      ignoredRoles: [],
      punishment: 'delete_warn',
      escalation: [
        { warns: 3, action: 'timeout', duration: '1h' },
        { warns: 5, action: 'kick' },
        { warns: 7, action: 'ban' }
      ]
    },
    logging: {
      enabled: true,
      logChannelId: '',
      defaultChannelId: '',
      ignoredChannels: [],
      ignoredRoles: [],
      embedTemplate: {
        title: '{event_title}',
        description: '{description}',
        color: '#6366F1',
        authorName: '',
        authorIconUrl: '',
        thumbnailUrl: '',
        imageUrl: '',
        footerText: 'Audit Logs',
        fields: []
      },
      splitChannels: {
        modLogs: '',
        messageLogs: '',
        memberLogs: '',
        voiceLogs: ''
      }
    },
    verification: {
      enabled: false,
      channelId: '',
      verifiedRoleId: '',
      messageId: '',
      captchaType: 'button'
    },
    stickyRoles: {
      enabled: true
    },
    reactionRoles: [],
    welcome: {
      enabled: false,
      channelId: '',
      message: 'Welcome {user} to **{server}**! You are member #{memberCount}.',
      outputMode: 'embed',
      sendCard: true,
      embed: {
        title: 'Welcome to {server}',
        description: 'Welcome {user} (**{username}**) to **{server}**! You are member #{memberCount}.',
        color: '#6366F1',
        authorName: '{server}',
        authorIconUrl: '',
        thumbnailUrl: '{user_avatar}',
        imageUrl: '',
        footerText: 'Member #{memberCount}',
        fields: []
      },
      displayCardConfig: {
        accentColor: '#6366F1',
        subtitle: 'Welcome to the community',
        statusLabel: 'JOINED',
        bottomImageUrl: ''
      },
      dmEnabled: false,
      dmType: 'text',
      dmText: 'Welcome {user.name} to **{server.name}**. You are member #{member.count}.',
      dmEmbed: {
        title: 'Welcome to {server.name}',
        description: 'Glad to have you here, {user.tag}. You are member #{member.count}.',
        color: '#6366F1',
        footer: 'Community Onboarding',
        buttons: []
      },
      dmBlockedCount: 0
    },
    farewell: {
      enabled: false,
      channelId: '',
      message: '{username} has left **{server}**.',
      outputMode: 'embed',
      sendCard: false,
      embed: {
        title: 'Member Departed — {server}',
        description: '**{username}** has left **{server}**. We now have {memberCount} members.',
        color: '#EF4444',
        authorName: '{server}',
        authorIconUrl: '',
        thumbnailUrl: '{user_avatar}',
        imageUrl: '',
        footerText: 'Remaining Members: {memberCount}',
        fields: []
      },
      displayCardConfig: {
        accentColor: '#EF4444',
        subtitle: 'Farewell from the community',
        statusLabel: 'DEPARTED',
        bottomImageUrl: ''
      },
      dmEnabled: false,
      dmType: 'text',
      dmText: 'You have left **{server.name}**, {user.name}. Feel free to rejoin anytime.',
      dmEmbed: {
        title: 'Departed {server.name}',
        description: 'Thanks for spending time with us, {user.tag}.',
        color: '#EF4444',
        footer: 'Server Departure',
        buttons: []
      },
      dmBlockedCount: 0
    },
    dm_blocked_count: 0,
    autoroles: {
      memberRoles: [],
      botRoles: []
    },
    voiceRoles: [],
    tickets: {
      enabled: true,
      categoryId: '',
      supportRoleId: '',
      logChannelId: '',
      categories: [
        { id: 'general', label: 'General Support', emoji: '🎫', description: 'Assistance with server questions' },
        { id: 'billing', label: 'Billing & Shop', emoji: '💳', description: 'Help with server store & perks' },
        { id: 'report', label: 'Player Report', emoji: '🚨', description: 'Report bad behavior or rule-breaking' }
      ]
    },
    leveling: {
      enabled: true,
      xpRate: 1.0,
      cooldownSeconds: 60,
      minXp: 15,
      maxXp: 25,
      ignoredChannels: [],
      ignoredRoles: [],
      voiceXpEnabled: true,
      voiceXpPerMinute: 10,
      announcementChannelId: '',
      message: 'Congratulations {user}, you leveled up to **Level {level}**.',
      levelRoles: []
    },
    economy: {
      currencySymbol: '🪙',
      currencyName: 'Coins',
      dailyMin: 100,
      dailyMax: 250,
      workMin: 50,
      workMax: 150,
      workCooldownMinutes: 30
    },
    starboard: {
      enabled: true,
      channelId: '',
      threshold: 3,
      emoji: '⭐'
    },
    suggestions: {
      enabled: true,
      channelId: ''
    },
    tempVoice: {
      enabled: false,
      creatorChannelId: '',
      categoryChannelId: ''
    },
    counting: {
      enabled: false,
      channelId: '',
      currentNumber: 0,
      lastUserId: ''
    },
    statChannels: {
      enabled: false,
      memberCountChannelId: '',
      onlineCountChannelId: '',
      counters: []
    },
    inviteTracking: {
      enabled: true,
      minAccountAgeDays: 7,
      subtractLeaves: true,
      rewards: [],
      joinChannelId: '',
      joinCardEnabled: true,
      joinAccentColor: '#5865F2',
      joinGradientStart: '#0B0E14',
      joinGradientEnd: '#131823',
      joinEmbed: {
        author: 'New Member Arrived!',
        description: 'Welcome {user} (**{user.tag}**) to **{server}**!\n\n📨 **Invited by:** {inviter} (**{inviter.tag}**)\n🏆 **Inviter Total:** **{inviter.invites}** invites (`{invite.code}`)\n👥 **Member Count:** #{member_count}',
        color: '#5865F2'
      },
      leaveChannelId: '',
      leaveEmbed: {
        description: '**{user.tag}** has left the server.\nInvited by **{inviter.tag}** — they now have **{inviter.invites}** invites.',
        color: '#EF4444'
      }
    }
  };
}

/**
 * Universal Collection CRUD Helpers (Supports SQLite, MySQL, PostgreSQL, and Local JSON Store)
 */
let dbUnavailableReason = null;
let lastDbError = null; // { code, message }

function formatDbError(err, driver = 'database') {
  const code = (err && err.code) ? String(err.code) : 'DB_ERROR';
  let message = (err && err.message) ? String(err.message) : `Failed to connect to ${driver}.`;
  if (code === 'MODULE_NOT_FOUND') {
    message = `The optional driver package for ${driver} is not installed on this server.`;
  } else if (code === 'ER_DBACCESS_DENIED_ERROR') {
    message = `${message} — User does not have access to this database — check the paired username and database name in Hostinger hPanel -> Databases`;
  } else if (code === 'ER_ACCESS_DENIED_ERROR') {
    message = `${message} — Invalid database username or password — verify credentials in Hostinger hPanel -> Databases`;
  }
  return { code, message };
}

function resolveSslConfig(driver, dbUrl, explicitSsl = null) {
  const { ssl: urlSsl } = setupStateRef.parseSslFromUrl(dbUrl || '');
  const effective = explicitSsl === true || explicitSsl === false
    ? explicitSsl
    : (urlSsl !== null ? urlSsl : null);

  if (effective === true) return { rejectUnauthorized: false };
  if (effective === false) return false;
  if (driver === 'postgres') {
    if (!dbUrl || dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1')) return false;
    return { rejectUnauthorized: false };
  }
  return undefined;
}

function createDbUnavailableError(message) {
  const err = new Error(message || 'Database temporarily unavailable.');
  err.code = 'DB_UNAVAILABLE';
  return err;
}

async function waitForDbInit(timeoutMs = 6000) {
  if (!initPromise) return;
  await Promise.race([
    initPromise.catch(() => {}),
    new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      if (t.unref) t.unref();
    })
  ]);
}

async function colGet(collectionName, docId, localMapKey = null) {
  if (dbDriver === 'unavailable') {
    throw createDbUnavailableError(dbUnavailableReason);
  }
  if (dbDriver === 'postgres' && pgPool) {
    const res = await pgPool.query('SELECT data FROM shared_collections WHERE collection_name = $1 AND doc_id = $2', [collectionName, docId]);
    return res.rows.length > 0 ? res.rows[0].data : null;
  }
  if (dbDriver === 'mysql' && mysqlPool) {
    const [rows] = await mysqlPool.query('SELECT data FROM shared_collections WHERE collection_name = ? AND doc_id = ?', [collectionName, docId]);
    if (rows && rows.length > 0) {
      return typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data;
    }
    return null;
  }
  if (dbDriver === 'sqlite' && sqliteDb) {
    const row = sqliteDb.prepare('SELECT data FROM shared_collections WHERE collection_name = ? AND doc_id = ?').get(collectionName, docId);
    return row ? JSON.parse(row.data) : null;
  }
  const key = localMapKey || collectionName;
  const storeCol = memoryStore[key];
  if (Array.isArray(storeCol)) {
    return storeCol.find(item => item.id === docId) || null;
  }
  return (storeCol && storeCol[docId]) || null;
}

async function colSet(collectionName, docId, data, localMapKey = null) {
  if (dbDriver === 'unavailable') {
    throw createDbUnavailableError(dbUnavailableReason);
  }
  if (dbDriver === 'postgres' && pgPool) {
    await pgPool.query(`
      INSERT INTO shared_collections (collection_name, doc_id, data, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (collection_name, doc_id)
      DO UPDATE SET data = $3, updated_at = NOW()
    `, [collectionName, docId, data]);
  } else if (dbDriver === 'mysql' && mysqlPool) {
    const json = JSON.stringify(data);
    await mysqlPool.query(`
      INSERT INTO shared_collections (collection_name, doc_id, data, updated_at)
      VALUES (?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = NOW()
    `, [collectionName, docId, json]);
  } else if (dbDriver === 'sqlite' && sqliteDb) {
    const json = JSON.stringify(data);
    sqliteDb.prepare(`
      INSERT INTO shared_collections (collection_name, doc_id, data, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(collection_name, doc_id)
      DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(collectionName, docId, json, Date.now());
  }

  const key = localMapKey || collectionName;
  if (Array.isArray(memoryStore[key])) {
    const idx = memoryStore[key].findIndex(item => item.id === docId);
    if (idx >= 0) memoryStore[key][idx] = data;
    else memoryStore[key].unshift(data);
  } else {
    if (!memoryStore[key]) memoryStore[key] = {};
    memoryStore[key][docId] = data;
  }
  if (dbDriver === 'local') saveLocalStore();
  return data;
}

async function colList(collectionName, filterFn = null, localMapKey = null) {
  if (dbDriver === 'unavailable') {
    throw createDbUnavailableError(dbUnavailableReason);
  }
  let items = [];
  if (dbDriver === 'postgres' && pgPool) {
    const res = await pgPool.query('SELECT data FROM shared_collections WHERE collection_name = $1', [collectionName]);
    items = res.rows.map(r => r.data);
  } else if (dbDriver === 'mysql' && mysqlPool) {
    const [rows] = await mysqlPool.query('SELECT data FROM shared_collections WHERE collection_name = ?', [collectionName]);
    items = (rows || []).map(r => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data));
  } else if (dbDriver === 'sqlite' && sqliteDb) {
    const rows = sqliteDb.prepare('SELECT data FROM shared_collections WHERE collection_name = ?').all(collectionName);
    items = rows.map(r => JSON.parse(r.data));
  } else {
    const key = localMapKey || collectionName;
    const storeCol = memoryStore[key];
    items = Array.isArray(storeCol) ? [...storeCol] : Object.values(storeCol || {});
  }
  return typeof filterFn === 'function' ? items.filter(filterFn) : items;
}

async function colDelete(collectionName, docId, localMapKey = null) {
  if (dbDriver === 'unavailable') {
    throw createDbUnavailableError(dbUnavailableReason);
  }
  if (dbDriver === 'postgres' && pgPool) {
    await pgPool.query('DELETE FROM shared_collections WHERE collection_name = $1 AND doc_id = $2', [collectionName, docId]);
  } else if (dbDriver === 'mysql' && mysqlPool) {
    await mysqlPool.query('DELETE FROM shared_collections WHERE collection_name = ? AND doc_id = ?', [collectionName, docId]);
  } else if (dbDriver === 'sqlite' && sqliteDb) {
    sqliteDb.prepare('DELETE FROM shared_collections WHERE collection_name = ? AND doc_id = ?').run(collectionName, docId);
  }
  const key = localMapKey || collectionName;
  if (Array.isArray(memoryStore[key])) {
    memoryStore[key] = memoryStore[key].filter(item => item.id !== docId);
  } else if (memoryStore[key]) {
    delete memoryStore[key][docId];
  }
  if (dbDriver === 'local') saveLocalStore();
  return true;
}

/**
 * Create SQL Tables across SQLite, PostgreSQL, and MySQL
 */
async function ensureSqlSchema(driver, conn) {
  if (driver === 'sqlite') {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS shared_collections (
        collection_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (collection_name, doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_coll_name ON shared_collections (collection_name);

      CREATE TABLE IF NOT EXISTS admin_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        panel_name TEXT DEFAULT 'OmniBots',
        created_at INTEGER NOT NULL,
        updated_at INTEGER DEFAULT 0,
        last_login INTEGER DEFAULT NULL
      );

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT,
        client_id TEXT,
        status TEXT,
        presence_status TEXT DEFAULT 'online',
        activity_type TEXT DEFAULT 'custom',
        activity_text TEXT DEFAULT NULL,
        activity_url TEXT DEFAULT NULL,
        presence_rotation_enabled INTEGER DEFAULT 0,
        presence_rotation_interval INTEGER DEFAULT 30,
        presence_activities TEXT DEFAULT '[]',
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_config (
        guild_id TEXT PRIMARY KEY,
        staff_role_id TEXT DEFAULT '',
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_staff_hierarchy (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        rank_title TEXT NOT NULL,
        hierarchy_level INTEGER NOT NULL DEFAULT 1,
        permissions_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_staff_hier_guild ON guild_staff_hierarchy (guild_id, hierarchy_level);

      CREATE TABLE IF NOT EXISTS application_forms (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        submission_mode TEXT NOT NULL DEFAULT 'discord_modal',
        web_theme_config TEXT NOT NULL DEFAULT '{}',
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS form_submissions (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        form_id TEXT NOT NULL,
        applicant_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        source TEXT NOT NULL DEFAULT 'discord',
        data TEXT NOT NULL,
        created_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_leaves (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_shifts (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_actions (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_config (
        guild_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_state (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_queue (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS settings (
        setting_key TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS bot_config (
        bot_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_social_alerts (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        creator_identifier TEXT NOT NULL,
        creator_name TEXT NOT NULL DEFAULT '',
        target_channel_id TEXT NOT NULL,
        ping_role_id TEXT NOT NULL DEFAULT '',
        custom_message TEXT NOT NULL DEFAULT '',
        alert_types TEXT NOT NULL DEFAULT 'all',
        last_item_id TEXT NOT NULL DEFAULT '',
        is_live INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        custom_embed_color TEXT NOT NULL DEFAULT '',
        custom_brand_title TEXT NOT NULL DEFAULT '',
        embed_config_json TEXT NOT NULL DEFAULT '{}',
        last_checked_at INTEGER DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_social_alerts_guild ON guild_social_alerts (guild_id);
      CREATE INDEX IF NOT EXISTS idx_social_alerts_enabled ON guild_social_alerts (enabled);

      CREATE TABLE IF NOT EXISTS guild_log_configs (
        guild_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        channel_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_log_configs_guild ON guild_log_configs (guild_id);

      CREATE TABLE IF NOT EXISTS guild_autoroles (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'humans',
        delay_seconds INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_autoroles_guild ON guild_autoroles (guild_id);

      CREATE TABLE IF NOT EXISTS saved_embeds (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        name TEXT NOT NULL,
        embed_json TEXT NOT NULL,
        last_channel_id TEXT DEFAULT '',
        last_message_id TEXT DEFAULT '',
        created_by TEXT DEFAULT '',
        created_at INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_saved_embeds_guild ON saved_embeds (guild_id);

      CREATE TABLE IF NOT EXISTS quarantined_members (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        saved_roles_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT DEFAULT '',
        moderator_id TEXT DEFAULT '',
        source TEXT DEFAULT 'manual',
        status TEXT NOT NULL DEFAULT 'quarantined',
        quarantined_at INTEGER DEFAULT 0,
        restored_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_quarantine_guild_user ON quarantined_members (guild_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_quarantine_guild_status ON quarantined_members (guild_id, status);

      CREATE TABLE IF NOT EXISTS server_snapshots (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        name TEXT NOT NULL,
        roles_json TEXT NOT NULL DEFAULT '[]',
        channels_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT DEFAULT '',
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_guild ON server_snapshots (guild_id);

      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        actor_id TEXT DEFAULT '',
        action_taken TEXT DEFAULT '',
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_guild ON security_events (guild_id, created_at);

      CREATE TABLE IF NOT EXISTS guild_rules_config (
        guild_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '{server} — Server Rules',
        description TEXT DEFAULT 'Please read and follow all rules below to keep our community welcoming and safe.',
        color TEXT DEFAULT '#6366F1',
        banner_url TEXT DEFAULT '',
        thumbnail_url TEXT DEFAULT '',
        footer_text TEXT DEFAULT '{server}',
        footer_icon_url TEXT DEFAULT '',
        show_timestamp INTEGER NOT NULL DEFAULT 1,
        layout_mode TEXT NOT NULL DEFAULT 'fields',
        channel_id TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_rules_items (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_rules_items_guild ON guild_rules_items (guild_id, position);
    `);
    // Safe additive column migrations for existing SQLite databases
    try {
      const scCols = conn.prepare('PRAGMA table_info(staff_config)').all().map(c => c.name);
      if (!scCols.includes('staff_role_id')) {
        conn.exec("ALTER TABLE staff_config ADD COLUMN staff_role_id TEXT DEFAULT ''");
      }
      const afCols = conn.prepare('PRAGMA table_info(application_forms)').all().map(c => c.name);
      if (!afCols.includes('submission_mode')) {
        conn.exec("ALTER TABLE application_forms ADD COLUMN submission_mode TEXT NOT NULL DEFAULT 'discord_modal'");
      }
      if (!afCols.includes('web_theme_config')) {
        conn.exec("ALTER TABLE application_forms ADD COLUMN web_theme_config TEXT NOT NULL DEFAULT '{}'");
      }
      const saCols = conn.prepare('PRAGMA table_info(guild_social_alerts)').all().map(c => c.name);
      if (!saCols.includes('embed_config_json')) {
        conn.exec("ALTER TABLE guild_social_alerts ADD COLUMN embed_config_json TEXT NOT NULL DEFAULT '{}'");
      }
      const botCols = conn.prepare('PRAGMA table_info(bots)').all().map(c => c.name);
      if (!botCols.includes('presence_status')) conn.exec("ALTER TABLE bots ADD COLUMN presence_status TEXT DEFAULT 'online'");
      if (!botCols.includes('activity_type')) conn.exec("ALTER TABLE bots ADD COLUMN activity_type TEXT DEFAULT 'custom'");
      if (!botCols.includes('activity_text')) conn.exec("ALTER TABLE bots ADD COLUMN activity_text TEXT DEFAULT NULL");
      if (!botCols.includes('activity_url')) conn.exec("ALTER TABLE bots ADD COLUMN activity_url TEXT DEFAULT NULL");
      if (!botCols.includes('presence_rotation_enabled')) conn.exec("ALTER TABLE bots ADD COLUMN presence_rotation_enabled INTEGER DEFAULT 0");
      if (!botCols.includes('presence_rotation_interval')) conn.exec("ALTER TABLE bots ADD COLUMN presence_rotation_interval INTEGER DEFAULT 30");
      if (!botCols.includes('presence_activities')) conn.exec("ALTER TABLE bots ADD COLUMN presence_activities TEXT DEFAULT '[]'");
      // One-time migration: seed presence_activities from legacy single activity columns when empty
      const legacyBotRows = conn.prepare("SELECT id, presence_status, activity_type, activity_text, activity_url, presence_activities FROM bots").all();
      for (const row of legacyBotRows) {
        const rawActs = row.presence_activities;
        let parsed = [];
        try { parsed = Array.isArray(rawActs) ? rawActs : (rawActs ? JSON.parse(rawActs) : []); } catch { parsed = []; }
        if ((!Array.isArray(parsed) || parsed.length === 0) && row.activity_text && String(row.activity_text).trim()) {
          const migrated = [{
            type: String(row.activity_type || 'custom').toLowerCase(),
            text: String(row.activity_text).trim().slice(0, 128),
            status: String(row.presence_status || 'online').toLowerCase(),
            url: row.activity_url ? String(row.activity_url).trim().slice(0, 512) : ''
          }];
          conn.prepare("UPDATE bots SET presence_activities = ? WHERE id = ?").run(JSON.stringify(migrated), row.id);
        }
      }
    } catch {}
  } else if (driver === 'postgres') {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS shared_collections (
        collection_name VARCHAR(64) NOT NULL,
        doc_id VARCHAR(128) NOT NULL,
        data JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (collection_name, doc_id)
      );
      CREATE INDEX IF NOT EXISTS idx_coll_name ON shared_collections (collection_name);

      CREATE TABLE IF NOT EXISTS admin_users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        panel_name VARCHAR(128) DEFAULT 'OmniBots',
        created_at BIGINT NOT NULL,
        updated_at BIGINT DEFAULT 0,
        last_login BIGINT DEFAULT NULL
      );

      CREATE TABLE IF NOT EXISTS bots (
        id VARCHAR(128) PRIMARY KEY,
        name VARCHAR(128),
        client_id VARCHAR(64),
        status VARCHAR(32),
        presence_status VARCHAR(24) DEFAULT 'online',
        activity_type VARCHAR(24) DEFAULT 'custom',
        activity_text VARCHAR(255) DEFAULT NULL,
        activity_url VARCHAR(512) DEFAULT NULL,
        presence_rotation_enabled BOOLEAN DEFAULT FALSE,
        presence_rotation_interval INTEGER DEFAULT 30,
        presence_activities JSONB DEFAULT '[]'::jsonb,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id VARCHAR(64) PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        staff_role_id VARCHAR(64) DEFAULT '',
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_staff_hierarchy (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        role_id VARCHAR(64) NOT NULL,
        rank_title VARCHAR(128) NOT NULL,
        hierarchy_level INTEGER NOT NULL DEFAULT 1,
        permissions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_staff_hier_guild ON guild_staff_hierarchy (guild_id, hierarchy_level);

      CREATE TABLE IF NOT EXISTS application_forms (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        submission_mode VARCHAR(32) NOT NULL DEFAULT 'discord_modal',
        web_theme_config JSONB NOT NULL DEFAULT '{}'::jsonb,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS form_submissions (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        form_id VARCHAR(128) NOT NULL,
        applicant_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        source VARCHAR(32) NOT NULL DEFAULT 'discord',
        data JSONB NOT NULL,
        created_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_leaves (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_shifts (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS staff_actions (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        action_type VARCHAR(64) NOT NULL,
        data JSONB NOT NULL,
        created_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_state (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS probation_queue (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data JSONB NOT NULL,
        created_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS settings (
        setting_key VARCHAR(128) PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS bot_config (
        bot_id VARCHAR(128) PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_social_alerts (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        platform VARCHAR(32) NOT NULL,
        creator_identifier VARCHAR(512) NOT NULL,
        creator_name VARCHAR(256) NOT NULL DEFAULT '',
        target_channel_id VARCHAR(64) NOT NULL,
        ping_role_id VARCHAR(64) NOT NULL DEFAULT '',
        custom_message TEXT NOT NULL DEFAULT '',
        alert_types VARCHAR(32) NOT NULL DEFAULT 'all',
        last_item_id VARCHAR(512) NOT NULL DEFAULT '',
        is_live BOOLEAN NOT NULL DEFAULT FALSE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        custom_embed_color VARCHAR(16) NOT NULL DEFAULT '',
        custom_brand_title VARCHAR(128) NOT NULL DEFAULT '',
        embed_config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        last_checked_at BIGINT DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        created_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_social_alerts_guild ON guild_social_alerts (guild_id);
      CREATE INDEX IF NOT EXISTS idx_social_alerts_enabled ON guild_social_alerts (enabled);

      CREATE TABLE IF NOT EXISTS guild_log_configs (
        guild_id VARCHAR(64) NOT NULL,
        event_key VARCHAR(64) NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        channel_id VARCHAR(64) NOT NULL DEFAULT '',
        updated_at BIGINT DEFAULT 0,
        PRIMARY KEY (guild_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS idx_log_configs_guild ON guild_log_configs (guild_id);

      CREATE TABLE IF NOT EXISTS guild_autoroles (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        role_id VARCHAR(64) NOT NULL,
        target_type VARCHAR(16) NOT NULL DEFAULT 'humans',
        delay_seconds INTEGER NOT NULL DEFAULT 0,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_autoroles_guild ON guild_autoroles (guild_id);

      CREATE TABLE IF NOT EXISTS saved_embeds (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL,
        embed_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        last_channel_id VARCHAR(64) DEFAULT '',
        last_message_id VARCHAR(64) DEFAULT '',
        created_by VARCHAR(128) DEFAULT '',
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_saved_embeds_guild ON saved_embeds (guild_id);

      CREATE TABLE IF NOT EXISTS quarantined_members (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        saved_roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        reason TEXT DEFAULT '',
        moderator_id VARCHAR(64) DEFAULT '',
        source VARCHAR(64) DEFAULT 'manual',
        status VARCHAR(32) NOT NULL DEFAULT 'quarantined',
        quarantined_at BIGINT DEFAULT 0,
        restored_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_quarantine_guild_user ON quarantined_members (guild_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_quarantine_guild_status ON quarantined_members (guild_id, status);

      CREATE TABLE IF NOT EXISTS server_snapshots (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        name VARCHAR(160) NOT NULL,
        roles_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        channels_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_by VARCHAR(128) DEFAULT '',
        created_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_snapshots_guild ON server_snapshots (guild_id);

      CREATE TABLE IF NOT EXISTS security_events (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        event_type VARCHAR(64) NOT NULL,
        actor_id VARCHAR(64) DEFAULT '',
        action_taken VARCHAR(128) DEFAULT '',
        details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_guild ON security_events (guild_id, created_at);

      CREATE TABLE IF NOT EXISTS guild_rules_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(256) NOT NULL DEFAULT '{server} — Server Rules',
        description TEXT DEFAULT 'Please read and follow all rules below to keep our community welcoming and safe.',
        color VARCHAR(16) DEFAULT '#6366F1',
        banner_url TEXT DEFAULT '',
        thumbnail_url TEXT DEFAULT '',
        footer_text VARCHAR(256) DEFAULT '{server}',
        footer_icon_url TEXT DEFAULT '',
        show_timestamp BOOLEAN NOT NULL DEFAULT TRUE,
        layout_mode VARCHAR(32) NOT NULL DEFAULT 'fields',
        channel_id VARCHAR(64) DEFAULT '',
        message_id VARCHAR(64) DEFAULT '',
        updated_at BIGINT DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS guild_rules_items (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        title VARCHAR(256) NOT NULL,
        description TEXT DEFAULT '',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_rules_items_guild ON guild_rules_items (guild_id, position);

      ALTER TABLE staff_config ADD COLUMN IF NOT EXISTS staff_role_id VARCHAR(64) DEFAULT '';
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS presence_status VARCHAR(24) DEFAULT 'online';
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS activity_type VARCHAR(24) DEFAULT 'custom';
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS activity_text VARCHAR(255) DEFAULT NULL;
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS activity_url VARCHAR(512) DEFAULT NULL;
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS presence_rotation_enabled BOOLEAN DEFAULT FALSE;
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS presence_rotation_interval INTEGER DEFAULT 30;
      ALTER TABLE bots ADD COLUMN IF NOT EXISTS presence_activities JSONB DEFAULT '[]'::jsonb;
      UPDATE bots
      SET presence_activities = jsonb_build_array(
        jsonb_build_object(
          'type', COALESCE(NULLIF(LOWER(activity_type), ''), 'custom'),
          'text', activity_text,
          'status', COALESCE(NULLIF(LOWER(presence_status), ''), 'online'),
          'url', COALESCE(activity_url, '')
        )
      )
      WHERE (presence_activities IS NULL OR jsonb_array_length(presence_activities) = 0)
        AND activity_text IS NOT NULL AND BTRIM(activity_text) <> '';
      ALTER TABLE application_forms ADD COLUMN IF NOT EXISTS submission_mode VARCHAR(32) NOT NULL DEFAULT 'discord_modal';
      ALTER TABLE application_forms ADD COLUMN IF NOT EXISTS web_theme_config JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE guild_social_alerts ADD COLUMN IF NOT EXISTS embed_config_json JSONB NOT NULL DEFAULT '{}'::jsonb;
    `);
  } else if (driver === 'mysql') {
    const statements = [
      `CREATE TABLE IF NOT EXISTS shared_collections (
        collection_name VARCHAR(64) NOT NULL,
        doc_id VARCHAR(128) NOT NULL,
        data LONGTEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (collection_name, doc_id),
        INDEX idx_coll_name (collection_name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS admin_users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        panel_name VARCHAR(128) DEFAULT 'OmniBots',
        created_at BIGINT NOT NULL,
        updated_at BIGINT DEFAULT 0,
        last_login BIGINT DEFAULT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS bots (
        id VARCHAR(128) PRIMARY KEY,
        name VARCHAR(128),
        client_id VARCHAR(64),
        status VARCHAR(32),
        presence_status VARCHAR(24) DEFAULT 'online',
        activity_type VARCHAR(24) DEFAULT 'custom',
        activity_text VARCHAR(255) DEFAULT NULL,
        activity_url VARCHAR(512) DEFAULT NULL,
        presence_rotation_enabled TINYINT(1) DEFAULT 0,
        presence_rotation_interval INT DEFAULT 30,
        presence_activities LONGTEXT,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_settings (
        guild_id VARCHAR(64) PRIMARY KEY,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS staff_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        staff_role_id VARCHAR(64) DEFAULT '',
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_staff_hierarchy (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        role_id VARCHAR(64) NOT NULL,
        rank_title VARCHAR(128) NOT NULL,
        hierarchy_level INT NOT NULL DEFAULT 1,
        permissions_json LONGTEXT NOT NULL,
        created_at BIGINT DEFAULT 0,
        INDEX idx_staff_hier_guild (guild_id, hierarchy_level)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS application_forms (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        submission_mode VARCHAR(32) NOT NULL DEFAULT 'discord_modal',
        web_theme_config LONGTEXT NOT NULL,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS form_submissions (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        form_id VARCHAR(128) NOT NULL,
        applicant_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'pending',
        source VARCHAR(32) NOT NULL DEFAULT 'discord',
        data LONGTEXT NOT NULL,
        created_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS staff_leaves (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS staff_shifts (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS staff_actions (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        action_type VARCHAR(64) NOT NULL,
        data LONGTEXT NOT NULL,
        created_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS probation_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS probation_state (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS probation_queue (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        status VARCHAR(32) NOT NULL,
        data LONGTEXT NOT NULL,
        created_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS settings (
        setting_key VARCHAR(128) PRIMARY KEY,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS bot_config (
        bot_id VARCHAR(128) PRIMARY KEY,
        data LONGTEXT NOT NULL,
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_social_alerts (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        platform VARCHAR(32) NOT NULL,
        creator_identifier VARCHAR(512) NOT NULL,
        creator_name VARCHAR(256) NOT NULL DEFAULT '',
        target_channel_id VARCHAR(64) NOT NULL,
        ping_role_id VARCHAR(64) NOT NULL DEFAULT '',
        custom_message LONGTEXT NOT NULL,
        alert_types VARCHAR(32) NOT NULL DEFAULT 'all',
        last_item_id VARCHAR(512) NOT NULL DEFAULT '',
        is_live TINYINT(1) NOT NULL DEFAULT 0,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        custom_embed_color VARCHAR(16) NOT NULL DEFAULT '',
        custom_brand_title VARCHAR(128) NOT NULL DEFAULT '',
        embed_config_json LONGTEXT,
        last_checked_at BIGINT DEFAULT 0,
        last_error TEXT,
        created_at BIGINT DEFAULT 0,
        INDEX idx_social_alerts_guild (guild_id),
        INDEX idx_social_alerts_enabled (enabled)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_log_configs (
        guild_id VARCHAR(64) NOT NULL,
        event_key VARCHAR(64) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        channel_id VARCHAR(64) NOT NULL DEFAULT '',
        updated_at BIGINT DEFAULT 0,
        PRIMARY KEY (guild_id, event_key),
        INDEX idx_log_configs_guild (guild_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_autoroles (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        role_id VARCHAR(64) NOT NULL,
        target_type VARCHAR(16) NOT NULL DEFAULT 'humans',
        delay_seconds INT NOT NULL DEFAULT 0,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0,
        INDEX idx_autoroles_guild (guild_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS saved_embeds (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        name VARCHAR(128) NOT NULL,
        embed_json LONGTEXT NOT NULL,
        last_channel_id VARCHAR(64) DEFAULT '',
        last_message_id VARCHAR(64) DEFAULT '',
        created_by VARCHAR(128) DEFAULT '',
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0,
        INDEX idx_saved_embeds_guild (guild_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS quarantined_members (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        saved_roles_json LONGTEXT NOT NULL,
        reason TEXT,
        moderator_id VARCHAR(64) DEFAULT '',
        source VARCHAR(64) DEFAULT 'manual',
        status VARCHAR(32) NOT NULL DEFAULT 'quarantined',
        quarantined_at BIGINT DEFAULT 0,
        restored_at BIGINT DEFAULT 0,
        INDEX idx_quarantine_guild_user (guild_id, user_id),
        INDEX idx_quarantine_guild_status (guild_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS server_snapshots (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        name VARCHAR(160) NOT NULL,
        roles_json LONGTEXT NOT NULL,
        channels_json LONGTEXT NOT NULL,
        created_by VARCHAR(128) DEFAULT '',
        created_at BIGINT DEFAULT 0,
        INDEX idx_snapshots_guild (guild_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS security_events (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        event_type VARCHAR(64) NOT NULL,
        actor_id VARCHAR(64) DEFAULT '',
        action_taken VARCHAR(128) DEFAULT '',
        details_json LONGTEXT NOT NULL,
        created_at BIGINT DEFAULT 0,
        INDEX idx_security_events_guild (guild_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_rules_config (
        guild_id VARCHAR(64) PRIMARY KEY,
        title VARCHAR(256) NOT NULL,
        description TEXT,
        color VARCHAR(16) DEFAULT '#6366F1',
        banner_url TEXT,
        thumbnail_url TEXT,
        footer_text VARCHAR(256) DEFAULT '{server}',
        footer_icon_url TEXT,
        show_timestamp TINYINT(1) NOT NULL DEFAULT 1,
        layout_mode VARCHAR(32) NOT NULL DEFAULT 'fields',
        channel_id VARCHAR(64) DEFAULT '',
        message_id VARCHAR(64) DEFAULT '',
        updated_at BIGINT DEFAULT 0
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      `CREATE TABLE IF NOT EXISTS guild_rules_items (
        id VARCHAR(128) PRIMARY KEY,
        guild_id VARCHAR(64) NOT NULL,
        position INT NOT NULL DEFAULT 0,
        title VARCHAR(256) NOT NULL,
        description TEXT,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        created_at BIGINT DEFAULT 0,
        updated_at BIGINT DEFAULT 0,
        INDEX idx_rules_items_guild (guild_id, position)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    ];
    for (const sql of statements) {
      await conn.query(sql);
    }
    // Safe MySQL additive column migrations for pre-existing tables
    const mysqlAlters = [
      ['staff_config', 'staff_role_id', "VARCHAR(64) DEFAULT ''"],
      ['application_forms', 'submission_mode', "VARCHAR(32) NOT NULL DEFAULT 'discord_modal'"],
      ['application_forms', 'web_theme_config', 'LONGTEXT'],
      ['guild_social_alerts', 'embed_config_json', 'LONGTEXT'],
      ['bots', 'presence_status', "VARCHAR(24) DEFAULT 'online'"],
      ['bots', 'activity_type', "VARCHAR(24) DEFAULT 'custom'"],
      ['bots', 'activity_text', 'VARCHAR(255) DEFAULT NULL'],
      ['bots', 'activity_url', 'VARCHAR(512) DEFAULT NULL'],
      ['bots', 'presence_rotation_enabled', 'TINYINT(1) DEFAULT 0'],
      ['bots', 'presence_rotation_interval', 'INT DEFAULT 30'],
      ['bots', 'presence_activities', 'LONGTEXT']
    ];
    for (const [tbl, col, colDef] of mysqlAlters) {
      try {
        const [cols] = await conn.query(
          'SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
          [tbl, col]
        );
        if (cols && cols[0] && Number(cols[0].cnt) === 0) {
          await conn.query(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${colDef}`);
        }
      } catch {}
    }
    try {
      const [legacyMysqlRows] = await conn.query(
        'SELECT id, presence_status, activity_type, activity_text, activity_url, presence_activities FROM bots'
      );
      for (const row of (legacyMysqlRows || [])) {
        let parsed = [];
        try { parsed = Array.isArray(row.presence_activities) ? row.presence_activities : (row.presence_activities ? JSON.parse(row.presence_activities) : []); } catch { parsed = []; }
        if ((!Array.isArray(parsed) || parsed.length === 0) && row.activity_text && String(row.activity_text).trim()) {
          const migrated = [{
            type: String(row.activity_type || 'custom').toLowerCase(),
            text: String(row.activity_text).trim().slice(0, 128),
            status: String(row.presence_status || 'online').toLowerCase(),
            url: row.activity_url ? String(row.activity_url).trim().slice(0, 512) : ''
          }];
          await conn.query('UPDATE bots SET presence_activities = ? WHERE id = ?', [JSON.stringify(migrated), row.id]);
        }
      }
    } catch {}
  }
}

/**
 * Test live connectivity for SQLite / MySQL / PostgreSQL before persisting setup
 */
async function testDatabaseConnection(opts = {}) {
  const setupState = require('./setupState');
  const driver = (opts.driver || 'sqlite').toLowerCase();

  if (driver === 'sqlite') {
    try {
      const { DatabaseSync } = require('node:sqlite');
      const targetPath = opts.sqlitePath || setupState.getDefaultSqlitePath();
      const testConn = new DatabaseSync(targetPath);
      testConn.prepare('SELECT 1 AS ok').get();
      testConn.close();
      return { ok: true, driver: 'sqlite', message: 'Connected successfully to local SQLite.' };
    } catch (err) {
      return { ok: false, driver: 'sqlite', error: err.message || 'SQLite error' };
    }
  }

  const dbUrl = setupState.buildDatabaseUrl(opts);
  if (!dbUrl) {
    return { ok: false, driver, error: 'Database connection details are required.' };
  }

  const parsedUrl = setupState.parseSslFromUrl(dbUrl);
  const explicitSsl = opts.ssl !== undefined ? setupState.normalizeSslFlag(opts.ssl) : (opts.dbSsl !== undefined ? setupState.normalizeSslFlag(opts.dbSsl) : undefined);

  if (driver === 'postgres' || dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://')) {
    let testPool = null;
    try {
      const { Pool } = require('pg');
      testPool = new Pool({
        connectionString: parsedUrl.url,
        connectionTimeoutMillis: 5000,
        query_timeout: 5000,
        max: 5,
        ssl: resolveSslConfig('postgres', dbUrl, explicitSsl)
      });
      const client = await testPool.connect();
      await client.query('SELECT 1');
      client.release();
      return { ok: true, driver: 'postgres', message: 'Connected successfully to PostgreSQL.' };
    } catch (err) {
      const formatted = formatDbError(err, 'postgres');
      return { ok: false, driver: 'postgres', errorCode: formatted.code, error: formatted.message };
    } finally {
      if (testPool) await testPool.end().catch(() => {});
    }
  }

  if (driver === 'mysql' || dbUrl.startsWith('mysql://')) {
    let testPool = null;
    try {
      const mysql = require('mysql2/promise');
      const sslCfg = resolveSslConfig('mysql', dbUrl, explicitSsl);
      testPool = mysql.createPool({
        uri: parsedUrl.url,
        connectTimeout: 5000,
        waitForConnections: true,
        connectionLimit: 5,
        enableKeepAlive: true,
        ...(sslCfg ? { ssl: sslCfg } : {})
      });
      await testPool.query('SELECT 1');
      return { ok: true, driver: 'mysql', message: 'Connected successfully to MySQL / MariaDB.' };
    } catch (err) {
      const formatted = formatDbError(err, 'mysql');
      return { ok: false, driver: 'mysql', errorCode: formatted.code, error: formatted.message };
    } finally {
      if (testPool) await testPool.end().catch(() => {});
    }
  }

  return { ok: false, driver, error: `Unsupported database driver: ${driver}` };
}

function safeParseJson(val, fallback = null) {
  if (!val) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

function maskVal(v) {
  if (!v || typeof v !== 'string') return '';
  const t = v.trim();
  if (!t) return '';
  if (t.length <= 8) return '••••••••';
  return `${t.slice(0, 4)}••••••••${t.slice(-4)}`;
}

async function mirrorSettingSql(settingKey, data) {
  const now = Date.now();
  try {
    if (dbDriver === 'postgres' && pgPool) {
      await pgPool.query(
        'INSERT INTO settings (setting_key, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (setting_key) DO UPDATE SET data = $2, updated_at = $3',
        [settingKey, data, now]
      );
    } else if (dbDriver === 'mysql' && mysqlPool) {
      await mysqlPool.query(
        'INSERT INTO settings (setting_key, data, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)',
        [settingKey, JSON.stringify(data), now]
      );
    } else if (dbDriver === 'sqlite' && sqliteDb) {
      sqliteDb.prepare(
        'INSERT INTO settings (setting_key, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
      ).run(settingKey, JSON.stringify(data), now);
    }
  } catch {}
}

async function mirrorBotConfigSql(botId, data) {
  const now = Date.now();
  const validStatuses = ['online', 'idle', 'dnd', 'invisible'];
  const validTypes = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
  const pStatus = validStatuses.includes(String(data.presence_status || data.presenceStatus || '').toLowerCase())
    ? String(data.presence_status || data.presenceStatus).toLowerCase()
    : 'online';
  const rotEnabled = data.presence_rotation_enabled === true || data.presence_rotation_enabled === 1 || data.presence_rotation_enabled === '1' || data.presence_rotation_enabled === 'true' || data.presence_rotation_enabled === 'on';
  const rotInterval = Math.max(15, parseInt(data.presence_rotation_interval, 10) || 30);
  let activities = [];
  if (Array.isArray(data.presence_activities)) {
    activities = data.presence_activities;
  } else if (typeof data.presence_activities === 'string' && data.presence_activities.trim()) {
    try {
      const parsed = JSON.parse(data.presence_activities);
      if (Array.isArray(parsed)) activities = parsed;
    } catch { activities = []; }
  }
  const firstAct = activities[0] || null;
  const aType = firstAct && validTypes.includes(String(firstAct.type || '').toLowerCase())
    ? String(firstAct.type).toLowerCase()
    : (validTypes.includes(String(data.activity_type || data.activityType || '').toLowerCase())
      ? String(data.activity_type || data.activityType).toLowerCase()
      : 'custom');
  const aText = firstAct
    ? (String(firstAct.text || '').trim().slice(0, 128) || null)
    : (data.activity_text !== undefined ? (data.activity_text || null) : (data.activityText !== undefined ? (data.activityText || null) : null));
  const aUrl = firstAct
    ? (String(firstAct.url || '').trim().slice(0, 512) || null)
    : (data.activity_url !== undefined ? (data.activity_url || null) : (data.activityUrl !== undefined ? (data.activityUrl || null) : null));
  const activitiesJson = JSON.stringify(activities);
  try {
    if (dbDriver === 'postgres' && pgPool) {
      await pgPool.query(
        'INSERT INTO bot_config (bot_id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (bot_id) DO UPDATE SET data = $2, updated_at = $3',
        [botId, data, now]
      );
      await pgPool.query(
        'INSERT INTO bots (id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13) ON CONFLICT (id) DO UPDATE SET name = $2, client_id = $3, status = $4, presence_status = $5, activity_type = $6, activity_text = $7, activity_url = $8, presence_rotation_enabled = $9, presence_rotation_interval = $10, presence_activities = $11::jsonb, data = $12, updated_at = $13',
        [botId, data.name || null, data.clientId || null, data.status || 'idle', pStatus, aType, aText, aUrl, rotEnabled, rotInterval, activitiesJson, data, now]
      );
    } else if (dbDriver === 'mysql' && mysqlPool) {
      const json = JSON.stringify(data);
      await mysqlPool.query(
        'INSERT INTO bot_config (bot_id, data, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = VALUES(updated_at)',
        [botId, json, now]
      );
      await mysqlPool.query(
        'INSERT INTO bots (id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), client_id = VALUES(client_id), status = VALUES(status), presence_status = VALUES(presence_status), activity_type = VALUES(activity_type), activity_text = VALUES(activity_text), activity_url = VALUES(activity_url), presence_rotation_enabled = VALUES(presence_rotation_enabled), presence_rotation_interval = VALUES(presence_rotation_interval), presence_activities = VALUES(presence_activities), data = VALUES(data), updated_at = VALUES(updated_at)',
        [botId, data.name || null, data.clientId || null, data.status || 'idle', pStatus, aType, aText, aUrl, rotEnabled ? 1 : 0, rotInterval, activitiesJson, json, now]
      );
    } else if (dbDriver === 'sqlite' && sqliteDb) {
      const json = JSON.stringify(data);
      sqliteDb.prepare(
        'INSERT INTO bot_config (bot_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(bot_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
      ).run(botId, json, now);
      sqliteDb.prepare(
        'INSERT INTO bots (id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, client_id = excluded.client_id, status = excluded.status, presence_status = excluded.presence_status, activity_type = excluded.activity_type, activity_text = excluded.activity_text, activity_url = excluded.activity_url, presence_rotation_enabled = excluded.presence_rotation_enabled, presence_rotation_interval = excluded.presence_rotation_interval, presence_activities = excluded.presence_activities, data = excluded.data, updated_at = excluded.updated_at'
      ).run(botId, data.name || null, data.clientId || null, data.status || 'idle', pStatus, aType, aText, aUrl, rotEnabled ? 1 : 0, rotInterval, activitiesJson, json, now);
    }
  } catch {}
}

/**
 * Connect to target DB, run CREATE TABLE IF NOT EXISTS migrations,
 * and inspect existing settings, bot_config, and guild_settings tables for automatic setup restoration.
 */
async function inspectDatabaseConnection(opts = {}) {
  const setupState = require('./setupState');
  const { decrypt } = require('./config');
  const driver = (opts.driver || 'sqlite').toLowerCase();

  let connType = driver;
  let sqliteConn = null;
  let pgPoolTmp = null;
  let pgClient = null;
  let mysqlPoolTmp = null;

  try {
    if (driver === 'sqlite' || driver === 'local') {
      connType = 'sqlite';
      const { DatabaseSync } = require('node:sqlite');
      const targetPath = opts.sqlitePath || setupState.getDefaultSqlitePath();
      const targetDir = path.dirname(targetPath);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      sqliteConn = new DatabaseSync(targetPath);
      await ensureSqlSchema('sqlite', sqliteConn);
    } else {
      const dbUrl = setupState.buildDatabaseUrl(opts);
      if (!dbUrl) {
        return { ok: false, driver, error: 'Database connection details are required.' };
      }
      const parsedUrl = setupState.parseSslFromUrl(dbUrl);
      const explicitSsl = opts.ssl !== undefined ? setupState.normalizeSslFlag(opts.ssl) : (opts.dbSsl !== undefined ? setupState.normalizeSslFlag(opts.dbSsl) : undefined);

      if (driver === 'postgres' || dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://')) {
        connType = 'postgres';
        const { Pool } = require('pg');
        pgPoolTmp = new Pool({
          connectionString: parsedUrl.url,
          connectionTimeoutMillis: 5000,
          query_timeout: 5000,
          max: 5,
          ssl: resolveSslConfig('postgres', dbUrl, explicitSsl)
        });
        pgClient = await pgPoolTmp.connect();
        await ensureSqlSchema('postgres', pgClient);
      } else if (driver === 'mysql' || dbUrl.startsWith('mysql://')) {
        connType = 'mysql';
        const mysql = require('mysql2/promise');
        const sslCfg = resolveSslConfig('mysql', dbUrl, explicitSsl);
        mysqlPoolTmp = mysql.createPool({
          uri: parsedUrl.url,
          connectTimeout: 5000,
          waitForConnections: true,
          connectionLimit: 5,
          enableKeepAlive: true,
          ...(sslCfg ? { ssl: sslCfg } : {})
        });
        await ensureSqlSchema('mysql', mysqlPoolTmp);
      } else {
        return { ok: false, driver, error: `Unsupported database driver: ${driver}` };
      }
    }

    const queryAll = async (sql, params = []) => {
      if (connType === 'sqlite' && sqliteConn) {
        return sqliteConn.prepare(sql).all(...params);
      }
      if (connType === 'postgres' && pgClient) {
        const res = await pgClient.query(sql, params);
        return res.rows || [];
      }
      if (connType === 'mysql' && mysqlPoolTmp) {
        const [rows] = await mysqlPoolTmp.query(sql, params);
        return rows || [];
      }
      return [];
    };

    // Query existing configuration tables: settings, bot_config, guild_settings, shared_collections, bots, admin_users
    const [settingsRows, botConfigRows, botRows, guildRows, collRows, adminRows] = await Promise.all([
      queryAll('SELECT setting_key, data FROM settings').catch(() => []),
      queryAll('SELECT bot_id, data FROM bot_config').catch(() => []),
      queryAll('SELECT id, name, client_id, status, data FROM bots').catch(() => []),
      queryAll('SELECT guild_id, data FROM guild_settings').catch(() => []),
      queryAll('SELECT collection_name, doc_id, data FROM shared_collections').catch(() => []),
      queryAll('SELECT username, panel_name FROM admin_users').catch(() => [])
    ]);

    let instanceCfg = null;
    let oauthCfg = null;
    const managedBots = [];
    const guildConfigs = [];
    let moduleTogglesCount = 0;

    for (const row of collRows) {
      const parsed = safeParseJson(row.data);
      if (!parsed) continue;
      if (row.collection_name === 'instanceConfig') instanceCfg = parsed;
      else if (row.collection_name === 'oauthConfig') oauthCfg = parsed;
      else if (row.collection_name === 'managedBots') managedBots.push(parsed);
      else if (row.collection_name === 'guildSettings') guildConfigs.push(parsed);
      else if (row.collection_name === 'commandsConfig') {
        moduleTogglesCount += Object.keys(parsed.modules || {}).length;
      }
    }

    // Merge normalized settings rows
    for (const row of settingsRows) {
      const parsed = safeParseJson(row.data);
      if (!parsed) continue;
      if ((row.setting_key === 'instanceConfig' || row.setting_key === 'instance' || row.setting_key === 'branding') && !instanceCfg) {
        instanceCfg = parsed;
      } else if ((row.setting_key === 'oauthConfig' || row.setting_key === 'oauth') && !oauthCfg) {
        oauthCfg = parsed;
      }
    }

    // Merge bot_config / bots rows
    for (const row of [...botConfigRows, ...botRows]) {
      const parsed = safeParseJson(row.data);
      const id = row.bot_id || row.id || parsed?.id;
      if (parsed && id && !managedBots.some(b => b.id === id)) {
        managedBots.push({ id, name: row.name || parsed.name, clientId: row.client_id || parsed.clientId, ...parsed });
      }
    }

    // Merge normalized guild_settings rows
    for (const row of guildRows) {
      const parsed = safeParseJson(row.data);
      if (parsed && !guildConfigs.some(g => (g.guildId || g.id) === (row.guild_id || parsed.guildId))) {
        guildConfigs.push(parsed);
      }
    }
    for (const gc of guildConfigs) {
      if (gc?.modules && typeof gc.modules === 'object') {
        moduleTogglesCount += Object.values(gc.modules).filter(Boolean).length;
      }
    }

    const primaryBot = managedBots.find(b => b.id === 'primary') || managedBots[0] || null;
    let rawBotToken = '';
    if (primaryBot?.tokenEncrypted) {
      rawBotToken = decrypt(primaryBot.tokenEncrypted) || '';
    } else if (primaryBot?.token) {
      rawBotToken = String(primaryBot.token);
    }

    let rawSecret = '';
    if (oauthCfg?.clientSecret) {
      rawSecret = decrypt(oauthCfg.clientSecret) || '';
    } else if (oauthCfg?.clientSecretPlain) {
      rawSecret = String(oauthCfg.clientSecretPlain);
    }

    const dashboardTitle = instanceCfg?.branding?.dashboardTitle || instanceCfg?.panelName || adminRows[0]?.panel_name || '';
    const botDisplayName = instanceCfg?.branding?.botDisplayName || primaryBot?.name || '';
    const logoUrl = instanceCfg?.branding?.logoUrl || primaryBot?.avatar || '';
    const themeMode = instanceCfg?.theme?.mode || '';
    const accentColor = instanceCfg?.theme?.accentColor || '';
    const accentPreset = instanceCfg?.theme?.accentPreset || '';
    const density = instanceCfg?.theme?.density || '';
    const clientId = oauthCfg?.clientId || instanceCfg?.discord?.clientId || primaryBot?.clientId || '';
    const callbackUrl = oauthCfg?.redirectUri || instanceCfg?.discord?.callbackUrl || '';

    const hasBotCredentials = Boolean(rawBotToken || clientId || rawSecret || managedBots.length > 0);
    const found = Boolean(
      hasBotCredentials ||
      dashboardTitle ||
      instanceCfg ||
      guildConfigs.length > 0 ||
      adminRows.length > 0
    );

    return {
      ok: true,
      driver: connType,
      message: `Connected successfully to ${connType === 'sqlite' ? 'SQLite' : connType.toUpperCase()}.`,
      restored: {
        found,
        hasAdmin: adminRows.length > 0,
        adminUsername: adminRows[0]?.username || '',
        hasBotCredentials,
        hasBotToken: Boolean(rawBotToken),
        maskedBotToken: rawBotToken ? maskVal(rawBotToken) : '',
        botDisplayName,
        botTag: primaryBot?.tag || '',
        botAvatar: primaryBot?.avatar || '',
        dashboardTitle,
        logoUrl,
        themeMode,
        accentColor,
        accentPreset,
        density,
        clientId,
        hasClientSecret: Boolean(rawSecret),
        maskedClientSecret: rawSecret ? maskVal(rawSecret) : '',
        callbackUrl,
        botsCount: managedBots.length,
        guildSettingsCount: guildConfigs.length,
        moduleTogglesCount
      }
    };
  } catch (err) {
    const formatted = formatDbError(err, driver);
    return { ok: false, driver: connType, errorCode: formatted.code, error: formatted.message };
  } finally {
    if (sqliteConn) try { sqliteConn.close(); } catch {}
    if (pgClient) try { pgClient.release(); } catch {}
    if (pgPoolTmp) try { await pgPoolTmp.end(); } catch {}
    if (mysqlPoolTmp) try { await mysqlPoolTmp.end(); } catch {}
  }
}

let initPromise = null;

/**
 * Initialize Database Connection (defaults cleanly to Local SQLite ./data/omnibots.db)
 */
async function initDatabase(overrideUrl = null) {
  if (!overrideUrl && initPromise) {
    return initPromise;
  }

  const runInit = async () => {
    const setupState = require('./setupState');
    const dbUrl = (overrideUrl || process.env.DATABASE_URL || setupState.getConfiguredDatabaseUrl() || '').trim();
    const explicitDriver = (process.env.DB_DRIVER || '').trim().toLowerCase();
    const setupDoc = setupState.readSetupFile();
    const configuredSsl = setupState.getConfiguredDatabaseSsl();
    const refuseEmptyFallback = Boolean(!overrideUrl && (setupState.isSetupCompletedSync() || (setupDoc && setupDoc.database && setupDoc.database.driver && setupDoc.database.driver !== 'local')));
    dbUnavailableReason = null;
    lastDbError = null;

    // Close prior pools if reconfiguring live after /setup
    if (overrideUrl) {
      if (pgPool) { try { await pgPool.end(); } catch {} pgPool = null; }
      if (mysqlPool) { try { await mysqlPool.end(); } catch {} mysqlPool = null; }
      if (sqliteDb) { try { sqliteDb.close(); } catch {} sqliteDb = null; }
    }

    const parsedDbUrl = setupState.parseSslFromUrl(dbUrl);

    if (dbUrl.startsWith('mongodb://') || dbUrl.startsWith('mongodb+srv://')) {
      try {
        const mongoose = require('mongoose');
        await mongoose.connect(dbUrl, { serverSelectionTimeoutMS: 8000 });
        dbDriver = 'mongodb';
        mongooseClient = mongoose;
        logger.success('Connected successfully to MongoDB Database', 'DATABASE');
        return;
      } catch (err) {
        const formatted = formatDbError(err, 'mongodb');
        if (refuseEmptyFallback) {
          dbDriver = 'unavailable';
          lastDbError = formatted;
          dbUnavailableReason = formatted.message;
          logger.error(`MongoDB connection failed [${formatted.code}]: ${formatted.message}; refusing to fall back to an empty local DB.`, err, 'DATABASE');
          return;
        }
        logger.error('MongoDB connection failed. Falling back to local store.', err, 'DATABASE');
      }
    } else if (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://')) {
      try {
        const { Pool } = require('pg');
        pgPool = new Pool({
          connectionString: parsedDbUrl.url,
          connectionTimeoutMillis: 5000,
          query_timeout: 5000,
          max: 5,
          ssl: resolveSslConfig('postgres', dbUrl, overrideUrl ? undefined : configuredSsl)
        });
        await Promise.race([
          (async () => {
            const client = await pgPool.connect();
            try {
              await ensureSqlSchema('postgres', client);
            } finally {
              client.release();
            }
          })(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('PostgreSQL connection timed out after 5000ms')), 5500))
        ]);
        dbDriver = 'postgres';
        logger.success('Connected successfully to PostgreSQL Database', 'DATABASE');
        return;
      } catch (err) {
        if (pgPool) { try { await pgPool.end(); } catch {} pgPool = null; }
        const formatted = formatDbError(err, 'postgres');
        if (refuseEmptyFallback) {
          dbDriver = 'unavailable';
          lastDbError = formatted;
          dbUnavailableReason = formatted.message;
          logger.error(`PostgreSQL connection failed [${formatted.code}]: ${formatted.message}; refusing to fall back to an empty SQLite file.`, err, 'DATABASE');
          return;
        }
        logger.error(`PostgreSQL connection failed (${formatted.message}). Falling back cleanly to local SQLite.`, err, 'DATABASE');
      }
    } else if (dbUrl.startsWith('mysql://') || explicitDriver === 'mysql') {
      try {
        const mysql = require('mysql2/promise');
        const sslCfg = resolveSslConfig('mysql', dbUrl, overrideUrl ? undefined : configuredSsl);
        mysqlPool = mysql.createPool(dbUrl ? {
          uri: parsedDbUrl.url,
          connectTimeout: 5000,
          waitForConnections: true,
          connectionLimit: 5,
          enableKeepAlive: true,
          ...(sslCfg ? { ssl: sslCfg } : {})
        } : {
          host: process.env.MYSQL_HOST || '127.0.0.1',
          port: parseInt(process.env.MYSQL_PORT || '3306', 10),
          user: process.env.MYSQL_USER || 'root',
          password: process.env.MYSQL_PASSWORD || '',
          database: process.env.MYSQL_DATABASE || 'omnibots',
          connectTimeout: 5000,
          waitForConnections: true,
          connectionLimit: 5,
          enableKeepAlive: true,
          ...(sslCfg ? { ssl: sslCfg } : {})
        });
        await Promise.race([
          ensureSqlSchema('mysql', mysqlPool),
          new Promise((_, reject) => setTimeout(() => reject(new Error('MySQL connection timed out after 5000ms')), 5500))
        ]);
        dbDriver = 'mysql';
        logger.success('Connected successfully to MySQL Database', 'DATABASE');
        return;
      } catch (err) {
        if (mysqlPool) { try { await mysqlPool.end(); } catch {} mysqlPool = null; }
        const formatted = formatDbError(err, 'mysql');
        if (refuseEmptyFallback) {
          dbDriver = 'unavailable';
          lastDbError = formatted;
          dbUnavailableReason = formatted.message;
          logger.error(`MySQL connection failed [${formatted.code}]: ${formatted.message}; refusing to fall back to an empty SQLite file.`, err, 'DATABASE');
          return;
        }
        logger.error(`MySQL connection failed (${formatted.message}). Falling back cleanly to local SQLite.`, err, 'DATABASE');
      }
    }

    // Default Zero-Config Database: Local SQLite in persistent data dir
    if (explicitDriver !== 'local') {
      try {
        const { DatabaseSync } = require('node:sqlite');
        const sqlitePath = dbUrl && (dbUrl.startsWith('sqlite:') || dbUrl.startsWith('file:'))
          ? dbUrl.replace(/^sqlite:(\/\/)?/, '').replace(/^file:/, '')
          : setupState.getDefaultSqlitePath();
        const sqliteDir = path.dirname(sqlitePath);
        if (!fs.existsSync(sqliteDir)) fs.mkdirSync(sqliteDir, { recursive: true });
        sqliteDb = new DatabaseSync(sqlitePath);
        sqliteDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY;');
        await ensureSqlSchema('sqlite', sqliteDb);
        dbDriver = 'sqlite';
        logger.success(`Connected successfully to SQLite Database (${sqlitePath})`, 'DATABASE');
        return;
      } catch (err) {
        const formatted = formatDbError(err, 'sqlite');
        if (refuseEmptyFallback) {
          dbDriver = 'unavailable';
          lastDbError = formatted;
          dbUnavailableReason = formatted.message;
          logger.error(`SQLite connection failed [${formatted.code}]: ${formatted.message}; refusing to fall back to JSON store.`, err, 'DATABASE');
          return;
        }
        logger.warn(`SQLite unavailable (${formatted.message}). Falling back to local JSON database.`, 'DATABASE');
      }
    }

    dbDriver = 'local';
    logger.info('Using persistent local JSON database (zero external setup required).', 'DATABASE');
  };

  initPromise = runInit().finally(() => {
    if (overrideUrl) initPromise = null;
  });
  return initPromise;
}

// Sanitize any legacy third-party Aim Setu links from saved welcome/farewell configs on read/write
function sanitizeLegacyGreetingSection(section) {
  if (!section || typeof section !== 'object') return { section, changed: false };
  let changed = false;
  const cleanStr = (val) => {
    if (typeof val !== 'string' || !/aim\s*setu|aimsetu\.com/i.test(val)) return val;
    changed = true;
    return val
      .replace(/https?:\/\/(?:[a-z0-9-]+\.)*aimsetu\.com[^\s)"]*/gi, '')
      .replace(/aim\s*setu/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  };
  const next = { ...section };
  if (typeof next.message === 'string') next.message = cleanStr(next.message);
  if (typeof next.dmText === 'string') next.dmText = cleanStr(next.dmText);
  if (next.embed && typeof next.embed === 'object') {
    next.embed = { ...next.embed };
    for (const k of ['title', 'titleUrl', 'url', 'description', 'authorName', 'authorUrl', 'authorIconUrl', 'thumbnailUrl', 'imageUrl', 'bannerUrl', 'footerText', 'footer', 'footerIconUrl']) {
      if (typeof next.embed[k] === 'string') next.embed[k] = cleanStr(next.embed[k]);
    }
  }
  if (next.dmEmbed && typeof next.dmEmbed === 'object') {
    next.dmEmbed = { ...next.dmEmbed };
    for (const k of ['title', 'description', 'footer', 'url', 'thumbnailUrl', 'imageUrl']) {
      if (typeof next.dmEmbed[k] === 'string') next.dmEmbed[k] = cleanStr(next.dmEmbed[k]);
    }
    if (Array.isArray(next.dmEmbed.buttons)) {
      const before = next.dmEmbed.buttons.length;
      next.dmEmbed.buttons = next.dmEmbed.buttons.filter(b => b && !/aimsetu\.com/i.test(String(b.url || '')));
      if (next.dmEmbed.buttons.length !== before) changed = true;
    }
  }
  return { section: next, changed };
}

/**
 * Database API Object
 */
const db = {
  init: initDatabase,
  reconfigureAndInit: async (overrideUrl) => initDatabase(overrideUrl),
  testConnection: testDatabaseConnection,
  inspectConnection: inspectDatabaseConnection,
  getDriver: () => dbDriver,
  isUnavailable: () => dbDriver === 'unavailable',
  getLastError: () => dbUnavailableReason,
  getLastErrorDetail: () => lastDbError,
  formatError: formatDbError,
  getHealthInfo: () => ({
    driver: dbDriver,
    ready: dbDriver !== 'unavailable' && Boolean(sqliteDb || mysqlPool || pgPool || mongooseClient || dbDriver === 'local'),
    unavailable: dbDriver === 'unavailable',
    error: lastDbError
  }),

  // 1. Guild Settings
  guilds: {
    async get(guildId) {
      const def = createDefaultGuildSettings(guildId);
      const cached = await colGet('guildSettings', guildId, 'guildSettings');
      if (cached) {
        const wClean = sanitizeLegacyGreetingSection(cached.welcome || {});
        const fClean = sanitizeLegacyGreetingSection(cached.farewell || {});
        const merged = {
          ...def,
          ...cached,
          modules: { ...def.modules, ...(cached.modules || {}) },
          welcome: {
            ...def.welcome,
            ...wClean.section,
            dmEmbed: { ...def.welcome.dmEmbed, ...(wClean.section?.dmEmbed || {}) }
          },
          farewell: {
            ...def.farewell,
            ...fClean.section,
            dmEmbed: { ...def.farewell.dmEmbed, ...(fClean.section?.dmEmbed || {}) }
          },
          dm_blocked_count: cached.dm_blocked_count ?? ((wClean.section?.dmBlockedCount || 0) + (fClean.section?.dmBlockedCount || 0))
        };
        if (wClean.changed || fClean.changed) {
          await colSet('guildSettings', guildId, merged, 'guildSettings').catch(() => {});
        }
        return merged;
      }
      await this.set(guildId, def);
      return def;
    },

    async set(guildId, data) {
      const def = createDefaultGuildSettings(guildId);
      const wClean = sanitizeLegacyGreetingSection(data.welcome || {});
      const fClean = sanitizeLegacyGreetingSection(data.farewell || {});
      const merged = {
        ...def,
        ...data,
        guildId,
        welcome: { ...def.welcome, ...wClean.section },
        farewell: { ...def.farewell, ...fClean.section }
      };
      return colSet('guildSettings', guildId, merged, 'guildSettings');
    },

    async update(guildId, partial) {
      const current = await this.get(guildId);
      const updated = { ...current, ...partial };
      return this.set(guildId, updated);
    },

    async incrementDmBlocked(guildId, kind = 'welcome') {
      const current = await this.get(guildId);
      const section = kind === 'farewell' ? 'farewell' : 'welcome';
      current[section] = {
        ...current[section],
        dmBlockedCount: (current[section]?.dmBlockedCount || 0) + 1
      };
      current.dm_blocked_count = (current.welcome?.dmBlockedCount || 0) + (current.farewell?.dmBlockedCount || 0);
      await this.set(guildId, current);
      return current.dm_blocked_count;
    }
  },

  // 2. Infractions & Auto-escalation
  infractions: {
    async add(record) {
      const entry = {
        id: `inf_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        timestamp: Date.now(),
        ...record
      };
      await colSet('infractions', entry.id, entry, 'infractions');
      return entry;
    },

    async list(guildId, userId = null) {
      const items = await colList(
        'infractions',
        i => i && i.guildId === guildId && (!userId || i.userId === userId),
        'infractions'
      );
      return items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    },

    async get(id) {
      return colGet('infractions', id, 'infractions');
    },

    async update(id, partial) {
      const current = await this.get(id);
      if (!current) return null;
      const updated = { ...current, ...partial, id: current.id, updatedAt: Date.now() };
      await colSet('infractions', current.id, updated, 'infractions');
      return updated;
    },

    async delete(id) {
      await colDelete('infractions', id, 'infractions');
      return true;
    },

    async clear(guildId, userId) {
      const items = await this.list(guildId, userId);
      for (const item of items) {
        if (item?.id) await colDelete('infractions', item.id, 'infractions');
      }
      return true;
    },

    async count(guildId, userId, type = null) {
      const list = await this.list(guildId, userId);
      return type ? list.filter(i => i.type === type).length : list.length;
    }
  },

  // 3. Sticky Roles
  stickyRoles: {
    async get(guildId, userId) {
      const key = `${guildId}_${userId}`;
      const doc = await colGet('stickyRoles', key, 'stickyRoles');
      if (!doc) return [];
      return Array.isArray(doc) ? doc : (doc.roles || []);
    },

    async set(guildId, userId, roles) {
      const key = `${guildId}_${userId}`;
      const data = { id: key, guildId, userId, roles, updatedAt: Date.now() };
      await colSet('stickyRoles', key, data, 'stickyRoles');
    },

    async remove(guildId, userId) {
      const key = `${guildId}_${userId}`;
      await colDelete('stickyRoles', key, 'stickyRoles');
    }
  },

  // 4. User Levels & XP
  levels: {
    async get(guildId, userId) {
      const key = `${guildId}_${userId}`;
      const def = { guildId, userId, xp: 0, level: 0, messages: 0, voiceMinutes: 0, lastXpEarned: 0 };
      const existing = await colGet('userLevels', key, 'userLevels');
      if (existing) return { ...def, ...existing };
      return def;
    },

    async save(guildId, userId, data) {
      const key = `${guildId}_${userId}`;
      await colSet('userLevels', key, { ...data, guildId, userId }, 'userLevels');
      return data;
    },

    async addXp(guildId, userId, amount) {
      const current = await this.get(guildId, userId);
      const { getLevel } = require('./utils/helpers');
      const oldLevel = current.level;
      current.xp += amount;
      current.level = getLevel(current.xp);
      current.messages = (current.messages || 0) + 1;
      current.lastXpEarned = Date.now();
      await this.save(guildId, userId, current);
      return {
        data: current,
        leveledUp: current.level > oldLevel,
        oldLevel,
        newLevel: current.level
      };
    },

    async addVoiceMinutes(guildId, userId, minutes, xpGain = 10) {
      const current = await this.get(guildId, userId);
      const { getLevel } = require('./utils/helpers');
      const oldLevel = current.level;
      current.xp += xpGain;
      current.level = getLevel(current.xp);
      current.voiceMinutes = (current.voiceMinutes || 0) + minutes;
      await this.save(guildId, userId, current);
      return {
        data: current,
        leveledUp: current.level > oldLevel,
        newLevel: current.level
      };
    },

    async getLeaderboard(guildId, limit = 50) {
      const items = await colList('userLevels', u => u && u.guildId === guildId, 'userLevels');
      return items
        .sort((a, b) => (b.xp || 0) - (a.xp || 0))
        .slice(0, limit);
    }
  },

  // 5. Economy & Shop
  economy: {
    async get(guildId, userId) {
      const key = `${guildId}_${userId}`;
      const def = { guildId, userId, wallet: 100, bank: 0, lastDaily: 0, dailyStreak: 0, lastWork: 0 };
      const existing = await colGet('economy', key, 'economy');
      if (existing) return { ...def, ...existing };
      return def;
    },

    async save(guildId, userId, data) {
      const key = `${guildId}_${userId}`;
      await colSet('economy', key, { ...data, guildId, userId }, 'economy');
      return data;
    },

    async addWallet(guildId, userId, amount) {
      const eco = await this.get(guildId, userId);
      eco.wallet = Math.max(0, (eco.wallet || 0) + amount);
      return this.save(guildId, userId, eco);
    },

    async getLeaderboard(guildId, limit = 50) {
      const items = await colList('economy', u => u && u.guildId === guildId, 'economy');
      return items
        .sort((a, b) => ((b.wallet || 0) + (b.bank || 0)) - ((a.wallet || 0) + (a.bank || 0)))
        .slice(0, limit);
    }
  },

  // 6. Shop Items
  shop: {
    async list(guildId) {
      return colList('shopItems', i => i && i.guildId === guildId, 'shopItems');
    },

    async add(item) {
      const entry = {
        id: item.id || `item_${Date.now()}`,
        createdAt: Date.now(),
        ...item
      };
      await colSet('shopItems', entry.id, entry, 'shopItems');
      return entry;
    },

    async remove(guildId, itemId) {
      const existing = await colGet('shopItems', itemId, 'shopItems');
      if (!existing || existing.guildId === guildId) {
        await colDelete('shopItems', itemId, 'shopItems');
      }
      return true;
    }
  },

  // 7. Support Tickets & Transcripts
  tickets: {
    async create(ticket) {
      const ticketId = ticket.ticketId || ticket.id || `ticket-${Date.now()}`;
      const entry = {
        id: ticketId,
        ticketId,
        botId: ticket.botId || 'primary',
        guildId: ticket.guildId,
        categoryId: ticket.categoryId || ticket.category || 'general',
        channelId: ticket.channelId,
        openerId: ticket.openerId || ticket.userId,
        openerTag: ticket.openerTag || ticket.userName || 'Unknown#0000',
        userId: ticket.openerId || ticket.userId,
        userName: ticket.openerTag || ticket.userName || 'Unknown#0000',
        claimedBy: ticket.claimedBy || null,
        claimedByTag: ticket.claimedByTag || null,
        status: ticket.status || 'open',
        answersJson: ticket.answersJson || [],
        htmlTranscript: ticket.htmlTranscript || ticket.transcriptHtml || null,
        transcriptHtml: ticket.htmlTranscript || ticket.transcriptHtml || null,
        locked: Boolean(ticket.locked),
        closeReason: ticket.closeReason || null,
        closedBy: ticket.closedBy || null,
        closedByTag: ticket.closedByTag || null,
        createdAt: ticket.createdAt || Date.now(),
        closedAt: ticket.closedAt || null
      };
      await colSet('tickets', entry.id, entry, 'tickets');
      return entry;
    },

    async get(ticketId) {
      const direct = await colGet('tickets', ticketId, 'tickets');
      if (direct) return direct;
      const all = await colList('tickets', t => t && (t.id === ticketId || t.ticketId === ticketId), 'tickets');
      return all[0] || null;
    },

    async getByChannel(channelId) {
      const all = await colList('tickets', t => t && t.channelId === channelId, 'tickets');
      return all[0] || null;
    },

    async update(ticketId, updateData) {
      const current = await this.get(ticketId);
      if (!current) return null;
      const updated = {
        ...current,
        ...updateData,
        htmlTranscript: updateData.htmlTranscript || updateData.transcriptHtml || current.htmlTranscript,
        transcriptHtml: updateData.htmlTranscript || updateData.transcriptHtml || current.transcriptHtml
      };
      await colSet('tickets', updated.id || ticketId, updated, 'tickets');
      return updated;
    },

    async list(guildId, botId = null) {
      const items = await colList(
        'tickets',
        t => t && t.guildId === guildId && (!botId || !t.botId || t.botId === botId),
        'tickets'
      );
      return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async delete(ticketId) {
      const existing = await this.get(ticketId);
      await colDelete('tickets', existing?.id || ticketId, 'tickets');
      return true;
    }
  },

  // 7b. Ticket Panels (Multi-Category Studio)
  ticketPanels: {
    async list(guildId, botId = null) {
      return colList(
        'ticketPanels',
        p => p && p.guildId === guildId && (!botId || !p.botId || p.botId === botId),
        'ticketPanels'
      );
    },

    async get(panelId) {
      return colGet('ticketPanels', panelId, 'ticketPanels');
    },

    async save(panelId, data) {
      const existing = (await this.get(panelId)) || {};
      const defaultEmbed = {
        title: 'Server Support Desk',
        description: 'Need assistance, have questions, or need to report an incident?\nSelect a department below to open a private ticket with our support staff.',
        color: '#5865F2',
        bannerUrl: '',
        thumbnailUrl: '',
        footer: 'Tickets are private and handled securely'
      };
      const mergedEmbed = data.panelEmbed
        ? { ...defaultEmbed, ...(existing.panelEmbed || {}), ...data.panelEmbed }
        : { ...defaultEmbed, ...(existing.panelEmbed || {}) };

      const entry = {
        id: panelId,
        botId: data.botId || existing.botId || 'primary',
        guildId: data.guildId || existing.guildId,
        channelId: data.channelId !== undefined ? data.channelId : (existing.channelId || ''),
        messageId: data.messageId !== undefined ? data.messageId : (existing.messageId || null),
        selectorStyle: data.selectorStyle || existing.selectorStyle || 'buttons',
        supportRoleId: data.supportRoleId !== undefined ? data.supportRoleId : (existing.supportRoleId || ''),
        logChannelId: data.logChannelId !== undefined ? data.logChannelId : (existing.logChannelId || ''),
        panelEmbed: mergedEmbed,
        categoryIds: Array.isArray(data.categoryIds) ? data.categoryIds : (existing.categoryIds || []),
        createdAt: existing.createdAt || Date.now(),
        updatedAt: Date.now()
      };

      await colSet('ticketPanels', panelId, entry, 'ticketPanels');
      return entry;
    },

    async delete(panelId) {
      await colDelete('ticketPanels', panelId, 'ticketPanels');
      return true;
    }
  },

  // 7c. Ticket Categories
  ticketCategories: {
    async list(guildId, botId = null) {
      const list = await colList(
        'ticketCategories',
        c => c && c.guildId === guildId && (!botId || !c.botId || c.botId === botId),
        'ticketCategories'
      );

      if (list.length === 0) {
        const defaults = [
          {
            id: `cat_general_${guildId}`,
            botId: botId || 'primary',
            guildId,
            name: 'General Support',
            emoji: '🎫',
            description: 'General server questions, help, and assistance',
            buttonColor: 'Primary',
            discordCategoryId: '',
            closedCategoryId: '',
            channelNamePattern: 'ticket-{category}-{username}-{count}',
            supportRoleIds: [],
            modalQuestions: [
              { id: 'reason', label: 'What do you need assistance with?', placeholder: 'Describe your issue in detail', style: 'paragraph', required: true }
            ],
            welcomeEmbed: {
              title: '🎫 Support Ticket Opened',
              description: 'Hello {user}! Thank you for opening a ticket. A staff member will be with you shortly.\nPlease review your answers below and provide any additional details.',
              color: '#5865F2'
            },
            maxOpenPerUser: 1,
            autoCloseInactiveHours: 0,
            createdAt: Date.now()
          },
          {
            id: `cat_billing_${guildId}`,
            botId: botId || 'primary',
            guildId,
            name: 'Billing & Shop',
            emoji: '💳',
            description: 'Help with server shop, donations, or economy transactions',
            buttonColor: 'Success',
            discordCategoryId: '',
            closedCategoryId: '',
            channelNamePattern: 'ticket-billing-{username}',
            supportRoleIds: [],
            modalQuestions: [
              { id: 'txn_id', label: 'Transaction / Order ID (if applicable)', placeholder: 'e.g. TXN-123456', style: 'short', required: false },
              { id: 'details', label: 'Please explain your purchase or payment query', placeholder: 'Provide order email or details', style: 'paragraph', required: true }
            ],
            welcomeEmbed: {
              title: '💳 Billing & Transactions Support',
              description: 'Hello {user}! Our billing coordinators will review your transaction details shortly.',
              color: '#57F287'
            },
            maxOpenPerUser: 1,
            autoCloseInactiveHours: 0,
            createdAt: Date.now()
          },
          {
            id: `cat_report_${guildId}`,
            botId: botId || 'primary',
            guildId,
            name: 'Player & Rule Report',
            emoji: '🚨',
            description: 'Report rule violations, harassment, or exploiters',
            buttonColor: 'Danger',
            discordCategoryId: '',
            closedCategoryId: '',
            channelNamePattern: 'report-{username}',
            supportRoleIds: [],
            modalQuestions: [
              { id: 'reported_user', label: 'User(s) being reported', placeholder: 'Username, tag, or User ID', style: 'short', required: true },
              { id: 'incident', label: 'Description of incident & proof links', placeholder: 'Explain what happened and paste links to screenshots/video', style: 'paragraph', required: true }
            ],
            welcomeEmbed: {
              title: '🚨 Incident Report',
              description: 'Hello {user}! Our moderation team has been alerted to this report. Please remain patient while staff reviews your evidence.',
              color: '#ED4245'
            },
            maxOpenPerUser: 2,
            autoCloseInactiveHours: 0,
            createdAt: Date.now()
          }
        ];
        return defaults;
      }
      return list;
    },

    async get(categoryId) {
      return colGet('ticketCategories', categoryId, 'ticketCategories');
    },

    async save(categoryId, data) {
      const existing = (await this.get(categoryId)) || {};
      const entry = {
        id: categoryId,
        botId: data.botId || existing.botId || 'primary',
        guildId: data.guildId || existing.guildId,
        name: data.name || existing.name || 'New Category',
        emoji: data.emoji !== undefined ? data.emoji : (existing.emoji || '🎫'),
        description: data.description !== undefined ? data.description : (existing.description || ''),
        buttonColor: data.buttonColor || existing.buttonColor || 'Primary',
        discordCategoryId: data.discordCategoryId || existing.discordCategoryId || '',
        closedCategoryId: data.closedCategoryId || existing.closedCategoryId || '',
        channelNamePattern: data.channelNamePattern || existing.channelNamePattern || 'ticket-{category}-{username}-{count}',
        supportRoleIds: Array.isArray(data.supportRoleIds) ? data.supportRoleIds : (existing.supportRoleIds || []),
        modalQuestions: Array.isArray(data.modalQuestions) ? data.modalQuestions : (existing.modalQuestions || []),
        welcomeEmbed: data.welcomeEmbed || existing.welcomeEmbed || {
          title: '🎫 Support Ticket Opened',
          description: 'Hello {user}! Thank you for reaching out. Support will be with you shortly.',
          color: '#5865F2'
        },
        maxOpenPerUser: parseInt(data.maxOpenPerUser, 10) || existing.maxOpenPerUser || 1,
        autoCloseInactiveHours: parseInt(data.autoCloseInactiveHours, 10) || 0,
        createdAt: existing.createdAt || Date.now(),
        updatedAt: Date.now()
      };

      await colSet('ticketCategories', categoryId, entry, 'ticketCategories');
      return entry;
    },

    async delete(categoryId) {
      await colDelete('ticketCategories', categoryId, 'ticketCategories');
      return true;
    }
  },

  // 7d. Staff & Community Application Forms (DM, Discord Modal Input, Custom Website Form [Premium])
  applicationForms: {
    defaultWebTheme() {
      return {
        accentColor: '#6366F1',
        surfaceStyle: 'elevated', // 'glass' | 'elevated' | 'minimal'
        pageTheme: 'match', // 'match' | 'dark' | 'light'
        bannerUrl: '',
        headline: '',
        subDescription: '',
        submitText: 'Submit Application',
        confirmationMessage: 'Your application has been recorded and sent to our staff review queue.'
      };
    },

    async list(guildId, botId = null) {
      const items = await colList(
        'applicationForms',
        f => f.guildId === guildId && (!botId || !f.botId || f.botId === botId),
        'applicationForms'
      );

      if (items.length === 0) {
        const defaultForm = {
          id: `app_mod_${guildId}`,
          formId: `app_mod_${guildId}`,
          botId: botId || 'primary',
          guildId,
          name: 'Staff Moderator Application',
          description: 'Apply to join our moderation and community support team!',
          isOpen: true,
          submission_mode: 'discord_modal',
          web_theme_config: this.defaultWebTheme(),
          panelEmbed: {
            title: 'Server Staff Applications',
            description: 'We are recruiting passionate, mature, and dedicated community moderators.\nClick the **Apply Now** button below to complete your staff application.',
            color: '#6366F1',
            bannerUrl: '',
            buttonText: 'Apply for Staff'
          },
          panelChannelId: '',
          panelMessageId: null,
          reviewChannelId: '',
          questions: [
            { id: 'q1', prompt: 'What is your age and timezone?', type: 'short', required: true, options: [] },
            { id: 'q2', prompt: 'Why do you want to become a moderator on this server?', type: 'paragraph', required: true, options: [] },
            { id: 'q3', prompt: 'What previous staff or moderation experience do you have?', type: 'paragraph', required: true, options: [] },
            { id: 'q4', prompt: 'How many hours per week can you actively dedicate to the server?', type: 'short', required: true, options: [] },
            { id: 'q5', prompt: 'How would you handle a member who is being toxic and harassing others?', type: 'paragraph', required: true, options: [] }
          ],
          requiredRoleIds: [],
          blockedRoleIds: [],
          minAccountAgeDays: 14,
          minServerDays: 3,
          reapplyCooldownHours: 72,
          acceptRoleIds: [],
          removeRoleIds: [],
          acceptDmEmbed: {
            title: 'Congratulations! Your Application Was Accepted',
            description: 'We are thrilled to welcome you to our staff team! Please check the staff channels for your onboarding steps.',
            color: '#10B981'
          },
          denyDmEmbed: {
            title: 'Application Update',
            description: 'Thank you for your interest in joining our staff team. Unfortunately, your application has not been accepted at this time.\nYou may re-apply once your cooldown expires.',
            color: '#EF4444'
          },
          createdAt: Date.now()
        };
        return [defaultForm];
      }
      return items.map(f => ({
        submission_mode: 'discord_modal',
        ...f,
        web_theme_config: { ...this.defaultWebTheme(), ...(f.web_theme_config || {}) }
      }));
    },

    async get(formId) {
      const f = await colGet('applicationForms', formId, 'applicationForms');
      if (!f) return null;
      return {
        submission_mode: 'discord_modal',
        ...f,
        web_theme_config: { ...this.defaultWebTheme(), ...(f.web_theme_config || {}) }
      };
    },

    async save(formId, data) {
      const existing = (await this.get(formId)) || {};
      const validModes = ['dm', 'discord_modal', 'web'];
      const rawMode = data.submission_mode || existing.submission_mode || 'discord_modal';
      const submission_mode = validModes.includes(rawMode) ? rawMode : 'discord_modal';
      const mergedWebTheme = {
        ...this.defaultWebTheme(),
        ...(existing.web_theme_config || {}),
        ...(data.web_theme_config || {})
      };

      const validOutputModes = ['embed', 'plain_text', 'display_card'];
      const rawOutputMode = data.outputMode || existing.outputMode || 'embed';
      const outputMode = validOutputModes.includes(rawOutputMode) ? rawOutputMode : 'embed';
      const category = (data.category || existing.category) === 'custom' ? 'custom' : 'staff';

      const defaultPanelEmbed = {
        title: data.name || existing.name || 'Server Application',
        description: data.description || existing.description || 'Review the requirements below and click **Apply Now** to submit your application.',
        color: '#6366F1',
        authorName: '{server}',
        authorIconUrl: '',
        thumbnailUrl: '',
        imageUrl: '',
        bannerUrl: '',
        footerText: 'Applications are reviewed privately by server staff',
        buttonText: 'Apply Now',
        fields: []
      };

      const rawPanelEmbed = data.panelEmbed || existing.panelEmbed || defaultPanelEmbed;
      const panelEmbed = {
        ...defaultPanelEmbed,
        ...rawPanelEmbed,
        imageUrl: rawPanelEmbed.imageUrl || rawPanelEmbed.bannerUrl || '',
        bannerUrl: rawPanelEmbed.bannerUrl || rawPanelEmbed.imageUrl || '',
        footerText: rawPanelEmbed.footerText || rawPanelEmbed.footer || defaultPanelEmbed.footerText,
        fields: Array.isArray(rawPanelEmbed.fields) ? rawPanelEmbed.fields : []
      };

      const defaultSubEmbed = {
        title: 'New Application: {position}',
        description: '**Applicant:** {user} (`{username}`)\n**Submitted via:** {source}\n**Server:** {server}',
        color: panelEmbed.color || '#6366F1',
        authorName: '{server}',
        authorIconUrl: '',
        thumbnailUrl: '{user_avatar}',
        imageUrl: panelEmbed.imageUrl || '',
        footerText: 'Applications Review Queue',
        fields: []
      };

      const entry = {
        id: formId,
        formId,
        botId: data.botId || existing.botId || 'primary',
        guildId: data.guildId || existing.guildId,
        category,
        name: data.name || existing.name || 'Staff Application',
        description: data.description !== undefined ? data.description : (existing.description || ''),
        isOpen: data.isOpen !== undefined ? Boolean(data.isOpen) : (existing.isOpen !== undefined ? existing.isOpen : true),
        submission_mode,
        outputMode,
        plainTextTemplate: data.plainTextTemplate !== undefined ? String(data.plainTextTemplate) : (existing.plainTextTemplate || '**{title}**\n{description}\nStatus: {status}'),
        web_theme_config: mergedWebTheme,
        panelEmbed,
        submissionEmbed: data.submissionEmbed ? { ...defaultSubEmbed, ...data.submissionEmbed } : (existing.submissionEmbed || defaultSubEmbed),
        displayCardConfig: {
          accentColor: panelEmbed.color || '#6366F1',
          subtitle: 'Click Apply Now to get started',
          statusLabel: (data.isOpen !== undefined ? Boolean(data.isOpen) : (existing.isOpen !== false)) ? 'OPEN' : 'CLOSED',
          bottomImageUrl: panelEmbed.imageUrl || '',
          ...(existing.displayCardConfig || {}),
          ...(data.displayCardConfig || {})
        },
        panelChannelId: data.panelChannelId || existing.panelChannelId || '',
        panelMessageId: data.panelMessageId || existing.panelMessageId || null,
        reviewChannelId: data.reviewChannelId !== undefined ? String(data.reviewChannelId) : (existing.reviewChannelId || ''),
        pingRoleId: data.pingRoleId !== undefined ? String(data.pingRoleId) : (existing.pingRoleId || ''),
        questions: Array.isArray(data.questions) ? data.questions : (existing.questions || []),
        requiredRoleIds: Array.isArray(data.requiredRoleIds) ? data.requiredRoleIds : (existing.requiredRoleIds || []),
        blockedRoleIds: Array.isArray(data.blockedRoleIds) ? data.blockedRoleIds : (existing.blockedRoleIds || []),
        minAccountAgeDays: data.minAccountAgeDays !== undefined ? (parseInt(data.minAccountAgeDays, 10) || 0) : (existing.minAccountAgeDays || 0),
        minServerDays: data.minServerDays !== undefined ? (parseInt(data.minServerDays, 10) || 0) : (existing.minServerDays || 0),
        reapplyCooldownHours: data.reapplyCooldownHours !== undefined ? (parseInt(data.reapplyCooldownHours, 10) || 0) : (existing.reapplyCooldownHours ?? 24),
        acceptRoleIds: Array.isArray(data.acceptRoleIds) ? data.acceptRoleIds : (existing.acceptRoleIds || []),
        removeRoleIds: Array.isArray(data.removeRoleIds) ? data.removeRoleIds : (existing.removeRoleIds || []),
        acceptDmEmbed: data.acceptDmEmbed || existing.acceptDmEmbed || {
          title: 'Application Accepted',
          description: 'Your application has been accepted!',
          color: '#10B981'
        },
        denyDmEmbed: data.denyDmEmbed || existing.denyDmEmbed || {
          title: 'Application Denied',
          description: 'Thank you for applying. Unfortunately your application was not accepted at this time.',
          color: '#EF4444'
        },
        createdAt: existing.createdAt || Date.now(),
        updatedAt: Date.now()
      };

      await colSet('applicationForms', formId, entry, 'applicationForms');

      // Mirror into normalized application_forms SQL table
      try {
        const now = entry.updatedAt;
        if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query(
            'INSERT INTO application_forms (id, guild_id, submission_mode, web_theme_config, data, updated_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO UPDATE SET submission_mode = $3, web_theme_config = $4, data = $5, updated_at = $6',
            [formId, entry.guildId || '', entry.submission_mode, entry.web_theme_config, entry, now]
          );
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query(
            'INSERT INTO application_forms (id, guild_id, submission_mode, web_theme_config, data, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE submission_mode = VALUES(submission_mode), web_theme_config = VALUES(web_theme_config), data = VALUES(data), updated_at = VALUES(updated_at)',
            [formId, entry.guildId || '', entry.submission_mode, JSON.stringify(entry.web_theme_config), JSON.stringify(entry), now]
          );
        } else if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare(
            'INSERT INTO application_forms (id, guild_id, submission_mode, web_theme_config, data, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET submission_mode = excluded.submission_mode, web_theme_config = excluded.web_theme_config, data = excluded.data, updated_at = excluded.updated_at'
          ).run(formId, entry.guildId || '', entry.submission_mode, JSON.stringify(entry.web_theme_config), JSON.stringify(entry), now);
        }
      } catch {}

      return entry;
    },

    async delete(formId) {
      await colDelete('applicationForms', formId, 'applicationForms');
      try {
        if (dbDriver === 'postgres' && pgPool) await pgPool.query('DELETE FROM application_forms WHERE id = $1', [formId]);
        else if (dbDriver === 'mysql' && mysqlPool) await mysqlPool.query('DELETE FROM application_forms WHERE id = ?', [formId]);
        else if (dbDriver === 'sqlite' && sqliteDb) sqliteDb.prepare('DELETE FROM application_forms WHERE id = ?').run(formId);
      } catch {}
      return true;
    }
  },

  // 7e. Application Submissions (Discord + Public Website Submissions)
  applicationSubmissions: {
    async list(guildId, formId = null, status = null) {
      const items = await colList(
        'applicationSubmissions',
        s => s.guildId === guildId && (!formId || s.formId === formId) && (!status || s.status === status),
        'applicationSubmissions'
      );
      return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async get(submissionId) {
      return colGet('applicationSubmissions', submissionId, 'applicationSubmissions');
    },

    async create(data) {
      const submissionId = data.submissionId || `sub_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`;
      const entry = {
        id: submissionId,
        submissionId,
        botId: data.botId || 'primary',
        guildId: data.guildId,
        formId: data.formId,
        applicantId: data.applicantId,
        applicantTag: data.applicantTag || 'Unknown#0000',
        applicantAvatar: data.applicantAvatar || '',
        answersJson: data.answersJson || [],
        source: data.source || 'discord', // 'dm' | 'discord_modal' | 'web' | 'discord'
        status: data.status || 'pending',
        upvotes: Array.isArray(data.upvotes) ? data.upvotes : [],
        downvotes: Array.isArray(data.downvotes) ? data.downvotes : [],
        reviewedBy: data.reviewedBy || null,
        reviewedByTag: data.reviewedByTag || null,
        reviewNote: data.reviewNote || '',
        interviewThreadId: data.interviewThreadId || null,
        reviewMessageId: data.reviewMessageId || null,
        createdAt: data.createdAt || Date.now(),
        reviewedAt: null
      };

      await colSet('applicationSubmissions', submissionId, entry, 'applicationSubmissions');

      try {
        if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query(
            'INSERT INTO form_submissions (id, guild_id, form_id, applicant_id, status, source, data, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO UPDATE SET status = $5, data = $7',
            [submissionId, entry.guildId, entry.formId, entry.applicantId, entry.status, entry.source, entry, entry.createdAt]
          );
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query(
            'INSERT INTO form_submissions (id, guild_id, form_id, applicant_id, status, source, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), data = VALUES(data)',
            [submissionId, entry.guildId, entry.formId, entry.applicantId, entry.status, entry.source, JSON.stringify(entry), entry.createdAt]
          );
        } else if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare(
            'INSERT INTO form_submissions (id, guild_id, form_id, applicant_id, status, source, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data'
          ).run(submissionId, entry.guildId, entry.formId, entry.applicantId, entry.status, entry.source, JSON.stringify(entry), entry.createdAt);
        }
      } catch {}

      return entry;
    },

    async update(submissionId, partial) {
      const current = await this.get(submissionId);
      if (!current) return null;
      const updated = { ...current, ...partial, updatedAt: Date.now() };
      await colSet('applicationSubmissions', submissionId, updated, 'applicationSubmissions');
      try {
        if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query('UPDATE form_submissions SET status = $1, data = $2 WHERE id = $3', [updated.status, updated, submissionId]);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query('UPDATE form_submissions SET status = ?, data = ? WHERE id = ?', [updated.status, JSON.stringify(updated), submissionId]);
        } else if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare('UPDATE form_submissions SET status = ?, data = ? WHERE id = ?').run(updated.status, JSON.stringify(updated), submissionId);
        }
      } catch {}
      return updated;
    },

    async delete(submissionId) {
      await colDelete('applicationSubmissions', submissionId, 'applicationSubmissions');
      try {
        if (dbDriver === 'postgres' && pgPool) await pgPool.query('DELETE FROM form_submissions WHERE id = $1', [submissionId]);
        else if (dbDriver === 'mysql' && mysqlPool) await mysqlPool.query('DELETE FROM form_submissions WHERE id = ?', [submissionId]);
        else if (dbDriver === 'sqlite' && sqliteDb) sqliteDb.prepare('DELETE FROM form_submissions WHERE id = ?').run(submissionId);
      } catch {}
      return true;
    }
  },

  // 8. Custom Commands
  customCommands: {
    async list(guildId) {
      return colList('customCommands', c => c && c.guildId === guildId, 'customCommands');
    },

    async get(guildId, trigger) {
      const clean = trigger.toLowerCase().trim();
      return colGet('customCommands', `${guildId}_${clean}`, 'customCommands');
    },

    async set(guildId, trigger, response, createdBy = 'Admin') {
      const clean = trigger.toLowerCase().trim();
      const id = `${guildId}_${clean}`;
      const entry = { id, guildId, trigger: clean, response, createdBy, updatedAt: Date.now() };
      await colSet('customCommands', id, entry, 'customCommands');
      return entry;
    },

    async remove(guildId, trigger) {
      const id = `${guildId}_${trigger.toLowerCase().trim()}`;
      await colDelete('customCommands', id, 'customCommands');
      return true;
    }
  },

  // 9. Suggestions
  suggestions: {
    async create(data) {
      const entry = {
        id: `sug_${Date.now()}`,
        status: 'pending',
        upvotes: [],
        downvotes: [],
        createdAt: Date.now(),
        ...data
      };
      await colSet('suggestions', entry.id, entry, 'suggestions');
      return entry;
    },

    async get(id) {
      return colGet('suggestions', id, 'suggestions');
    },

    async list(guildId) {
      const items = await colList('suggestions', s => s && String(s.guildId) === String(guildId), 'suggestions');
      return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async delete(id) {
      await colDelete('suggestions', id, 'suggestions');
      return true;
    },

    async update(id, updateData) {
      const current = await this.get(id);
      if (!current) return null;
      const updated = { ...current, ...updateData };
      await colSet('suggestions', id, updated, 'suggestions');
      return updated;
    }
  },

  // 10. Giveaways
  giveaways: {
    async create(data) {
      const entry = {
        id: data.messageId,
        createdAt: Date.now(),
        ended: false,
        entries: [],
        ...data
      };
      await colSet('giveaways', entry.id, entry, 'giveaways');
      return entry;
    },

    async get(messageId) {
      return colGet('giveaways', messageId, 'giveaways');
    },

    async getActive() {
      return colList('giveaways', g => g && !g.ended, 'giveaways');
    },

    async list(guildId) {
      const items = await colList('giveaways', g => g && String(g.guildId) === String(guildId), 'giveaways');
      return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async delete(messageId) {
      await colDelete('giveaways', String(messageId), 'giveaways');
      return true;
    },

    async update(messageId, updateData) {
      const current = await this.get(messageId);
      if (!current) return null;
      const updated = { ...current, ...updateData };
      await colSet('giveaways', messageId, updated, 'giveaways');
      return updated;
    }
  },

  // 11. Starboard Registry
  starboard: {
    async get(originalMessageId) {
      return colGet('starboard', originalMessageId, 'starboard');
    },

    async set(originalMessageId, data) {
      await colSet('starboard', originalMessageId, data, 'starboard');
    }
  },

  // 12. Audit & Activity Logs
  auditLogs: {
    async log(guildId, type, description, metadata = {}) {
      const entry = {
        id: `log_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        guildId,
        type,
        description,
        metadata,
        timestamp: Date.now()
      };
      await colSet('auditLogs', entry.id, entry, 'auditLogs');
      return entry;
    },

    async getRecent(guildId, limit = 20) {
      const items = await colList('auditLogs', l => l && l.guildId === guildId, 'auditLogs');
      return items
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
        .slice(0, limit);
    },

    async countToday(guildId, type = null) {
      const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
      const items = await colList(
        'auditLogs',
        l => l && l.guildId === guildId && (l.timestamp || 0) >= oneDayAgo && (!type || l.type === type),
        'auditLogs'
      );
      return items.length;
    }
  },

  // 13. Persistent Web Sessions (SQLite WAL / MySQL / Postgres / Local Memory)
  sessions: {
    async get(sid) {
      return colGet('sessions', sid, 'sessions');
    },

    async set(sid, sessData, expires) {
      const entry = {
        sid,
        data: sessData,
        expires: expires ? new Date(expires).toISOString() : null,
        updatedAt: Date.now()
      };
      return colSet('sessions', sid, entry, 'sessions');
    },

    async destroy(sid) {
      return colDelete('sessions', sid, 'sessions');
    }
  },

  // 14. Global Bot Presence Settings
  botSettings: {
    async get() {
      const existing = await colGet('botSettings', 'global', 'botSettings');
      if (existing) return { ...createDefaultBotSettings(), ...existing };
      const def = createDefaultBotSettings();
      await this.set(def);
      return def;
    },

    async set(data) {
      const current = (await colGet('botSettings', 'global', 'botSettings')) || createDefaultBotSettings();
      const sanitized = {
        ...current,
        ...data,
        status: ['online', 'idle', 'dnd', 'invisible'].includes(data.status) ? data.status : (current.status || 'online'),
        rotationEnabled: typeof data.rotationEnabled === 'boolean' ? data.rotationEnabled : (current.rotationEnabled ?? false),
        rotationIntervalSeconds: Math.max(15, parseInt(data.rotationIntervalSeconds, 10) || 30),
        activities: Array.isArray(data.activities) && data.activities.length > 0 ? data.activities : (current.activities || []),
        updatedAt: Date.now()
      };

      await colSet('botSettings', 'global', sanitized, 'botSettings');
      return sanitized;
    }
  },

  // 15. Server Invites Tracker
  invites: {
    async get(guildId, userId) {
      const key = `${guildId}_${userId}`;
      const existing = await colGet('invites', key, 'invites');
      if (existing) return existing;
      return {
        guildId,
        userId,
        regular: 0,
        bonus: 0,
        leaves: 0,
        fake: 0,
        total: 0,
        updatedAt: Date.now()
      };
    },

    async save(guildId, userId, data) {
      const key = `${guildId}_${userId}`;
      const entry = {
        guildId,
        userId,
        regular: Math.max(0, parseInt(data.regular, 10) || 0),
        bonus: parseInt(data.bonus, 10) || 0,
        leaves: Math.max(0, parseInt(data.leaves, 10) || 0),
        fake: Math.max(0, parseInt(data.fake, 10) || 0),
        total: Math.max(0, parseInt(data.total, 10) || 0),
        updatedAt: Date.now()
      };

      await colSet('invites', key, entry, 'invites');
      return entry;
    },

    async recordJoin(guildId, userId, isFake = false) {
      const record = await this.get(guildId, userId);
      record.total = (record.total || 0) + 1;
      if (isFake) {
        record.fake = (record.fake || 0) + 1;
      } else {
        record.regular = (record.regular || 0) + 1;
      }
      return this.save(guildId, userId, record);
    },

    async recordLeave(guildId, userId) {
      const record = await this.get(guildId, userId);
      record.leaves = (record.leaves || 0) + 1;
      return this.save(guildId, userId, record);
    },

    async addBonus(guildId, userId, amount) {
      const record = await this.get(guildId, userId);
      record.bonus = (record.bonus || 0) + parseInt(amount, 10);
      return this.save(guildId, userId, record);
    },

    async reset(guildId, userId = null) {
      if (userId) {
        const resetData = {
          guildId,
          userId,
          regular: 0,
          bonus: 0,
          leaves: 0,
          fake: 0,
          total: 0,
          updatedAt: Date.now()
        };
        return this.save(guildId, userId, resetData);
      }

      const items = await colList('invites', item => item && item.guildId === guildId, 'invites');
      for (const item of items) {
        await colDelete('invites', `${guildId}_${item.userId}`, 'invites');
      }
      return true;
    },

    async getLeaderboard(guildId, limit = 100) {
      const list = await colList('invites', item => item && item.guildId === guildId, 'invites');

      return list
        .map(item => {
          const regular = item.regular || 0;
          const bonus = item.bonus || 0;
          const leaves = item.leaves || 0;
          const fake = item.fake || 0;
          const net = regular + bonus - leaves;
          return {
            ...item,
            regular,
            bonus,
            leaves,
            fake,
            net
          };
        })
        .sort((a, b) => b.net - a.net)
        .slice(0, limit);
    }
  },

  // 16. Joined Member Attribution (Tracks who invited which member)
  inviteMembers: {
    async get(guildId, memberId) {
      return colGet('inviteMembers', `${guildId}_${memberId}`, 'inviteMembers');
    },

    async set(guildId, memberId, data) {
      const key = `${guildId}_${memberId}`;
      const entry = {
        guildId,
        memberId,
        inviterId: data.inviterId || 'UNKNOWN',
        code: data.code || null,
        isFake: Boolean(data.isFake),
        joinedAt: data.joinedAt || Date.now()
      };

      await colSet('inviteMembers', key, entry, 'inviteMembers');
      return entry;
    },

    async remove(guildId, memberId) {
      await colDelete('inviteMembers', `${guildId}_${memberId}`, 'inviteMembers');
      return true;
    }
  },

  // 17. Discord Verification-Compliant Legal Documents
  legalDocuments: {
    async get() {
      const existing = await colGet('legalDocuments', 'global', 'legalDocuments');
      if (existing) return existing;
      const def = createDefaultLegalDocuments();
      await this.set(def);
      return def;
    },

    async set(data) {
      const current = (await colGet('legalDocuments', 'global', 'legalDocuments')) || createDefaultLegalDocuments();
      const contactEmail = data.contactEmail || current.contactEmail || 'support@yourdomain.com';
      const supportServerInvite = data.supportServerInvite || current.supportServerInvite || 'https://discord.gg/yourserver';

      const entry = {
        privacyPolicy: {
          content: data.privacyPolicy?.content || (typeof data.privacyPolicy === 'string' ? data.privacyPolicy : current.privacyPolicy?.content || getDefaultPrivacyPolicy(contactEmail, supportServerInvite)),
          updatedAt: data.privacyPolicy?.updatedAt || new Date().toISOString()
        },
        termsOfService: {
          content: data.termsOfService?.content || (typeof data.termsOfService === 'string' ? data.termsOfService : current.termsOfService?.content || getDefaultTermsOfService(contactEmail, supportServerInvite)),
          updatedAt: data.termsOfService?.updatedAt || new Date().toISOString()
        },
        contactEmail,
        supportServerInvite,
        updatedAt: new Date().toISOString()
      };

      await colSet('legalDocuments', 'global', entry, 'legalDocuments');
      return entry;
    },

    async resetToDefault(contactEmail, supportServer) {
      const email = contactEmail || 'support@yourdomain.com';
      const support = supportServer || 'https://discord.gg/yourserver';
      const def = createDefaultLegalDocuments(email, support);
      return this.set(def);
    }
  },

  // 18. GDPR / Discord Developer Policy User Data Deletion Engine
  compliance: {
    async deleteUserData(userId) {
      if (!userId) throw new Error('User ID is required for data deletion');

      const result = {
        userId,
        levelsPurged: 0,
        economyPurged: 0,
        invitesPurged: 0,
        memberAttributionPurged: 0,
        stickyRolesPurged: 0,
        birthdaysPurged: 0,
        infractionsPurged: 0,
        timestamp: Date.now()
      };

      const levels = await colList('userLevels', l => l && l.userId === userId, 'userLevels');
      for (const l of levels) {
        await colDelete('userLevels', `${l.guildId}_${l.userId}`, 'userLevels');
        result.levelsPurged++;
      }

      const ecos = await colList('economy', e => e && e.userId === userId, 'economy');
      for (const e of ecos) {
        await colDelete('economy', `${e.guildId}_${e.userId}`, 'economy');
        result.economyPurged++;
      }

      const invs = await colList('invites', i => i && i.userId === userId, 'invites');
      for (const i of invs) {
        await colDelete('invites', `${i.guildId}_${i.userId}`, 'invites');
        result.invitesPurged++;
      }

      const invMembers = await colList('inviteMembers', m => m && m.memberId === userId, 'inviteMembers');
      for (const m of invMembers) {
        await colDelete('inviteMembers', `${m.guildId}_${m.memberId}`, 'inviteMembers');
        result.memberAttributionPurged++;
      }

      const stickies = await colList('stickyRoles', s => s && !Array.isArray(s) && s.userId === userId, 'stickyRoles');
      for (const s of stickies) {
        await colDelete('stickyRoles', s.id || `${s.guildId}_${s.userId}`, 'stickyRoles');
        result.stickyRolesPurged++;
      }

      const infs = await colList('infractions', i => i && (i.targetId === userId || i.userId === userId), 'infractions');
      for (const i of infs) {
        if (i.id) await colDelete('infractions', i.id, 'infractions');
        result.infractionsPurged++;
      }

      const guilds = await colList('guildSettings', g => g && g.birthdays && g.birthdays[userId], 'guildSettings');
      for (const g of guilds) {
        delete g.birthdays[userId];
        await colSet('guildSettings', g.guildId, g, 'guildSettings');
        result.birthdaysPurged++;
      }

      logger.info(`Completed user data purge for User ID ${userId}`, 'COMPLIANCE');
      return result;
    }
  },

  // 19. Admin Authentication & Setup (admin_users SQL table + collection store)
  admin: {
    async hasAdmin({ includeEnv = true } = {}) {
      if (dbDriver === 'postgres' && pgPool) {
        const r1 = await pgPool.query('SELECT COUNT(*) FROM admin_users').catch(() => ({ rows: [{ count: '0' }] }));
        if (parseInt(r1.rows[0].count, 10) > 0) return true;
        const r2 = await pgPool.query("SELECT COUNT(*) FROM shared_collections WHERE collection_name = 'adminUsers'").catch(() => ({ rows: [{ count: '0' }] }));
        if (parseInt(r2.rows[0].count, 10) > 0) return true;
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [r1] = await mysqlPool.query('SELECT COUNT(*) AS cnt FROM admin_users').catch(() => [[{ cnt: 0 }]]);
        if (r1[0]?.cnt > 0) return true;
        const [r2] = await mysqlPool.query("SELECT COUNT(*) AS cnt FROM shared_collections WHERE collection_name = 'adminUsers'").catch(() => [[{ cnt: 0 }]]);
        if (r2[0]?.cnt > 0) return true;
      } else if (dbDriver === 'sqlite' && sqliteDb) {
        const r1 = sqliteDb.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get();
        if (r1 && r1.cnt > 0) return true;
        const r2 = sqliteDb.prepare("SELECT COUNT(*) AS cnt FROM shared_collections WHERE collection_name = 'adminUsers'").get();
        if (r2 && r2.cnt > 0) return true;
      } else {
        if (memoryStore.adminUsers && Object.keys(memoryStore.adminUsers).length > 0) return true;
      }

      if (includeEnv && (process.env.ADMIN_PASSWORD_HASH || (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD !== 'change_this_master_password_immediately'))) {
        return true;
      }
      return false;
    },

    async createAdmin(username, passwordHash, panelName = 'OmniBots') {
      const cleanUsername = (username || 'admin').trim().toLowerCase();
      const now = Date.now();
      const userDoc = {
        username: cleanUsername,
        passwordHash,
        panelName: (panelName || 'OmniBots').trim() || 'OmniBots',
        createdAt: now,
        updatedAt: now,
        lastLogin: null
      };

      if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO admin_users (username, password_hash, panel_name, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $4)
          ON CONFLICT (username) DO UPDATE SET password_hash = $2, panel_name = $3, updated_at = $4
        `, [cleanUsername, passwordHash, userDoc.panelName, now]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO admin_users (username, password_hash, panel_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), panel_name = VALUES(panel_name), updated_at = VALUES(updated_at)
        `, [cleanUsername, passwordHash, userDoc.panelName, now, now]);
      } else if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO admin_users (username, password_hash, panel_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, panel_name = excluded.panel_name, updated_at = excluded.updated_at
        `).run(cleanUsername, passwordHash, userDoc.panelName, now, now);
      }

      await colSet('adminUsers', cleanUsername, userDoc, 'adminUsers');
      return userDoc;
    },

    async getAdmin(username) {
      const cleanUsername = (username || '').trim().toLowerCase();
      if (!cleanUsername) return null;

      await waitForDbInit(6000);
      if (dbDriver === 'unavailable') {
        throw createDbUnavailableError(dbUnavailableReason || 'Database temporarily unavailable.');
      }

      if (dbDriver === 'postgres' && pgPool) {
        const r = await pgPool.query('SELECT id, username, password_hash, panel_name, created_at, last_login FROM admin_users WHERE LOWER(username) = LOWER($1) LIMIT 1', [cleanUsername]);
        if (r.rows.length > 0) {
          const row = r.rows[0];
          return { id: row.id, username: row.username, passwordHash: row.password_hash ?? row.passwordHash, panelName: row.panel_name, createdAt: Number(row.created_at), lastLogin: row.last_login ? Number(row.last_login) : null };
        }
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT id, username, password_hash, panel_name, created_at, last_login FROM admin_users WHERE LOWER(username) = LOWER(?) LIMIT 1', [cleanUsername]);
        if (rows && rows.length > 0) {
          const row = rows[0];
          return { id: row.id, username: row.username, passwordHash: row.password_hash ?? row.passwordHash, panelName: row.panel_name, createdAt: Number(row.created_at), lastLogin: row.last_login ? Number(row.last_login) : null };
        }
      } else if (dbDriver === 'sqlite' && sqliteDb) {
        const row = sqliteDb.prepare('SELECT id, username, password_hash, panel_name, created_at, last_login FROM admin_users WHERE LOWER(username) = LOWER(?) LIMIT 1').get(cleanUsername);
        if (row) {
          return { id: row.id, username: row.username, passwordHash: row.password_hash ?? row.passwordHash, panelName: row.panel_name, createdAt: Number(row.created_at), lastLogin: row.last_login ? Number(row.last_login) : null };
        }
      }

      const fallbackDoc = await colGet('adminUsers', cleanUsername, 'adminUsers');
      if (fallbackDoc) return fallbackDoc;

      // Environment fallback
      const envUsername = (process.env.ADMIN_USERNAME || 'admin').trim().toLowerCase();
      if (cleanUsername === envUsername) {
        if (process.env.ADMIN_PASSWORD_HASH) {
          return { username: envUsername, passwordHash: process.env.ADMIN_PASSWORD_HASH };
        }
        if (process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD !== 'change_this_master_password_immediately') {
          const { hashPasswordSync } = require('./utils/password');
          return { username: envUsername, passwordHash: hashPasswordSync(process.env.ADMIN_PASSWORD) };
        }
      }

      return null;
    },

    async updateAdmin(currentUsername, { newUsername = null, newPasswordHash = null } = {}) {
      const oldClean = (currentUsername || '').trim().toLowerCase();
      const targetClean = (newUsername || oldClean).trim().toLowerCase();
      const existing = await this.getAdmin(oldClean);
      if (!existing) throw new Error('Admin user not found.');

      const passwordHash = newPasswordHash || existing.passwordHash;
      const now = Date.now();

      if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('UPDATE admin_users SET username = $1, password_hash = $2, updated_at = $3 WHERE LOWER(username) = LOWER($4)', [targetClean, passwordHash, now, oldClean]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('UPDATE admin_users SET username = ?, password_hash = ?, updated_at = ? WHERE LOWER(username) = LOWER(?)', [targetClean, passwordHash, now, oldClean]);
      } else if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('UPDATE admin_users SET username = ?, password_hash = ?, updated_at = ? WHERE LOWER(username) = LOWER(?)').run(targetClean, passwordHash, now, oldClean);
      }

      if (targetClean !== oldClean) {
        await colDelete('adminUsers', oldClean, 'adminUsers');
      }
      const updatedDoc = { ...existing, username: targetClean, passwordHash, updatedAt: now };
      await colSet('adminUsers', targetClean, updatedDoc, 'adminUsers');
      return updatedDoc;
    },

    async updateLastLogin(username) {
      const clean = (username || '').trim().toLowerCase();
      const now = Date.now();
      try {
        if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query('UPDATE admin_users SET last_login = $1 WHERE LOWER(username) = LOWER($2)', [now, clean]);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query('UPDATE admin_users SET last_login = ? WHERE LOWER(username) = LOWER(?)', [now, clean]);
        } else if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare('UPDATE admin_users SET last_login = ? WHERE LOWER(username) = LOWER(?)').run(now, clean);
        }
        const doc = await colGet('adminUsers', clean, 'adminUsers');
        if (doc) await colSet('adminUsers', clean, { ...doc, lastLogin: now }, 'adminUsers');
      } catch {}
    }
  },

  // 20. Managed Discord Bots (Multi-Bot Engine)
  managedBots: {
    _normPresenceActivities(rawActs, fallbackStatus = 'online', legacy = null) {
      const validStatuses = ['online', 'idle', 'dnd', 'invisible'];
      const validTypes = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
      let arr = null;
      if (Array.isArray(rawActs)) {
        arr = rawActs;
      } else if (typeof rawActs === 'string' && rawActs.trim()) {
        try {
          const parsed = JSON.parse(rawActs);
          if (Array.isArray(parsed)) arr = parsed;
        } catch { arr = null; }
      }
      const cleaned = [];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue;
          const type = validTypes.includes(String(item.type || '').trim().toLowerCase())
            ? String(item.type).trim().toLowerCase()
            : 'custom';
          const text = String(item.text || '').trim().slice(0, 128);
          const rawItemStatus = String(item.status || '').trim().toLowerCase();
          const status = validStatuses.includes(rawItemStatus) ? rawItemStatus : '';
          const url = String(item.url || '').trim().slice(0, 512);
          if (type === 'none' || text) {
            cleaned.push({ type, text, status: status || fallbackStatus, url });
          }
        }
      }
      // Migrate legacy single activity ONLY when presence_activities was empty/uninitialized
      if (cleaned.length === 0 && legacy) {
        const legText = String(legacy.text || '').trim().slice(0, 128);
        const legType = validTypes.includes(String(legacy.type || '').trim().toLowerCase())
          ? String(legacy.type).trim().toLowerCase()
          : 'custom';
        const legUrl = String(legacy.url || '').trim().slice(0, 512);
        if (legText) {
          cleaned.push({ type: legType, text: legText, status: fallbackStatus, url: legUrl });
        }
      }
      return cleaned;
    },

    _normPresence(entry, sqlRow = null) {
      if (!entry) return null;
      const validStatuses = ['online', 'idle', 'dnd', 'invisible'];
      const validTypes = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
      const rawStatus = sqlRow?.presence_status ?? entry.presence_status ?? entry.presenceStatus ?? 'online';
      const rawType = sqlRow?.activity_type ?? entry.activity_type ?? entry.activityType ?? 'custom';
      const rawText = sqlRow?.activity_text !== undefined ? sqlRow.activity_text : (entry.activity_text !== undefined ? entry.activity_text : (entry.activityText ?? null));
      const rawUrl = sqlRow?.activity_url !== undefined ? sqlRow.activity_url : (entry.activity_url !== undefined ? entry.activity_url : (entry.activityUrl ?? null));
      const rawRotEnabled = sqlRow?.presence_rotation_enabled !== undefined ? sqlRow.presence_rotation_enabled : (entry.presence_rotation_enabled ?? false);
      const rawRotInterval = sqlRow?.presence_rotation_interval !== undefined ? sqlRow.presence_rotation_interval : (entry.presence_rotation_interval ?? 30);

      const presence_status = validStatuses.includes(String(rawStatus).toLowerCase()) ? String(rawStatus).toLowerCase() : 'online';
      const legacyType = validTypes.includes(String(rawType).toLowerCase()) ? String(rawType).toLowerCase() : 'custom';
      const legacyText = rawText ? String(rawText) : '';
      const legacyUrl = rawUrl ? String(rawUrl) : '';
      const presence_rotation_enabled = rawRotEnabled === true || rawRotEnabled === 1 || rawRotEnabled === '1' || rawRotEnabled === 'true' || rawRotEnabled === 'on';
      const presence_rotation_interval = Math.max(15, parseInt(rawRotInterval, 10) || 30);

      // Prefer SQL column if it is a non-empty array, else entry's array, else SQL row's value
      const sqlActs = sqlRow?.presence_activities;
      const entryActs = entry.presence_activities;
      let chosenRawActs;
      const hasEntryActs = Array.isArray(entryActs);
      const sqlActsParsed = Array.isArray(sqlActs) ? sqlActs : (typeof sqlActs === 'string' && sqlActs.trim() ? safeParseJson(sqlActs) : null);
      if (Array.isArray(sqlActsParsed) && sqlActsParsed.length > 0) {
        chosenRawActs = sqlActsParsed;
      } else if (hasEntryActs && entryActs.length > 0) {
        chosenRawActs = entryActs;
      } else if (hasEntryActs) {
        chosenRawActs = entryActs;
      } else {
        chosenRawActs = sqlActsParsed ?? null;
      }

      const presence_activities = this._normPresenceActivities(
        chosenRawActs,
        presence_status,
        { type: legacyType, text: legacyText, url: legacyUrl }
      );
      const firstAct = presence_activities[0] || null;
      const activity_type = firstAct ? firstAct.type : legacyType;
      const activity_text = firstAct ? firstAct.text : legacyText;
      const activity_url = firstAct ? firstAct.url : legacyUrl;

      return {
        ...entry,
        presence_status,
        activity_type,
        activity_text,
        activity_url,
        presence_rotation_enabled,
        presence_rotation_interval,
        presence_activities
      };
    },

    async list() {
      const sqlRowsMap = new Map();
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          const rows = sqliteDb.prepare('SELECT id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data FROM bots').all();
          for (const r of rows) sqlRowsMap.set(String(r.id), r);
        } else if (dbDriver === 'postgres' && pgPool) {
          const r = await pgPool.query('SELECT id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data FROM bots');
          for (const row of r.rows) sqlRowsMap.set(String(row.id), row);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [rows] = await mysqlPool.query('SELECT id, name, client_id, status, presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities, data FROM bots');
          for (const row of (rows || [])) sqlRowsMap.set(String(row.id), row);
        }
      } catch {}

      const list = await colList('managedBots', null, 'managedBots');
      if (list && list.length > 0) {
        return list.map(b => this._normPresence(b, sqlRowsMap.get(String(b.id))));
      }
      const fromSql = [];
      for (const r of sqlRowsMap.values()) {
        const parsed = safeParseJson(r.data);
        if (parsed) fromSql.push(this._normPresence(parsed, r));
      }
      return fromSql;
    },

    async get(botId) {
      let sqlRow = null;
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          sqlRow = sqliteDb.prepare('SELECT presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities FROM bots WHERE id = ?').get(String(botId));
        } else if (dbDriver === 'postgres' && pgPool) {
          const r = await pgPool.query('SELECT presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities FROM bots WHERE id = $1', [String(botId)]);
          sqlRow = r.rows[0] || null;
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [rows] = await mysqlPool.query('SELECT presence_status, activity_type, activity_text, activity_url, presence_rotation_enabled, presence_rotation_interval, presence_activities FROM bots WHERE id = ?', [String(botId)]);
          sqlRow = rows?.[0] || null;
        }
      } catch {}
      const entry = await colGet('managedBots', botId, 'managedBots');
      return this._normPresence(entry, sqlRow);
    },

    async save(botId, data) {
      const existing = (await this.get(botId)) || {};
      const next = { ...existing, ...data, id: botId, updatedAt: Date.now() };
      // If caller explicitly passed presence_activities as an empty array, clear legacy fields so nothing resurrects
      if (Array.isArray(data.presence_activities) && data.presence_activities.length === 0) {
        next.presence_activities = [];
        next.activity_type = 'none';
        next.activity_text = '';
        next.activity_url = '';
      }
      const merged = this._normPresence(next);
      await colSet('managedBots', botId, merged, 'managedBots');
      await mirrorBotConfigSql(botId, merged);
      return merged;
    },

    async updatePresence(botId, presence = {}) {
      const existing = await this.get(botId);
      if (!existing) return null;
      const validStatuses = ['online', 'idle', 'dnd', 'invisible'];
      const validTypes = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
      const presence_status = validStatuses.includes(String(presence.presence_status || '').toLowerCase())
        ? String(presence.presence_status).toLowerCase()
        : (existing.presence_status || 'online');
      const presence_rotation_enabled = presence.presence_rotation_enabled !== undefined
        ? (presence.presence_rotation_enabled === true || presence.presence_rotation_enabled === 1 || presence.presence_rotation_enabled === '1' || presence.presence_rotation_enabled === 'true' || presence.presence_rotation_enabled === 'on')
        : Boolean(existing.presence_rotation_enabled);
      const presence_rotation_interval = presence.presence_rotation_interval !== undefined
        ? Math.max(15, parseInt(presence.presence_rotation_interval, 10) || 30)
        : Math.max(15, parseInt(existing.presence_rotation_interval, 10) || 30);

      let presence_activities;
      let activity_type;
      let activity_text;
      let activity_url;
      if (Array.isArray(presence.presence_activities)) {
        presence_activities = this._normPresenceActivities(presence.presence_activities, presence_status, null);
        const first = presence_activities[0] || null;
        activity_type = first ? first.type : 'none';
        activity_text = first ? first.text : '';
        activity_url = first ? first.url : '';
      } else {
        activity_type = validTypes.includes(String(presence.activity_type || '').toLowerCase())
          ? String(presence.activity_type).toLowerCase()
          : (existing.activity_type || 'custom');
        activity_text = presence.activity_text !== undefined ? String(presence.activity_text || '').trim().slice(0, 128) : (existing.activity_text || '');
        activity_url = presence.activity_url !== undefined ? String(presence.activity_url || '').trim().slice(0, 512) : (existing.activity_url || '');
        presence_activities = activity_text
          ? [{ type: activity_type, text: activity_text, status: presence_status, url: activity_url }]
          : (existing.presence_activities || []);
      }

      const patch = {
        presence_status,
        presence_rotation_enabled,
        presence_rotation_interval,
        presence_activities,
        activity_type,
        activity_text,
        activity_url
      };
      if (presence.name !== undefined && String(presence.name).trim()) {
        patch.name = String(presence.name).trim().slice(0, 64);
      }
      return this.save(botId, patch);
    },

    async updateStatus(botId, status) {
      const bot = await this.get(botId);
      if (bot) {
        bot.status = status;
        await this.save(botId, bot);
      }
    },

    async delete(botId) {
      await colDelete('managedBots', botId, 'managedBots');
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare('DELETE FROM bots WHERE id = ?').run(botId);
          sqliteDb.prepare('DELETE FROM bot_config WHERE bot_id = ?').run(botId);
        } else if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query('DELETE FROM bots WHERE id = $1', [botId]);
          await pgPool.query('DELETE FROM bot_config WHERE bot_id = $1', [botId]);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query('DELETE FROM bots WHERE id = ?', [botId]);
          await mysqlPool.query('DELETE FROM bot_config WHERE bot_id = ?', [botId]);
        }
      } catch {}
      return true;
    }
  },

  // 21. Per-Guild Commands & Permissions Configuration
  commandsConfig: {
    async get(guildId) {
      const def = {
        guildId,
        prefix: '!',
        secondaryPrefixes: [],
        allowMentionPrefix: true,
        commands: {},
        modules: {
          moderation: true,
          automod: true,
          logging: true,
          invites: true,
          reactionRoles: true,
          tickets: true,
          leveling: true,
          economy: true,
          tempVoice: true,
          community: true,
          automation: true,
          staff: true,
          probation: true
        }
      };

      const stored = await colGet('commandsConfig', guildId, 'commandsConfig');
      if (stored) {
        return {
          ...def,
          ...stored,
          modules: { ...def.modules, ...(stored.modules || {}) }
        };
      }
      return def;
    },

    async set(guildId, data) {
      const current = await this.get(guildId);
      const entry = { ...current, ...data, guildId, updatedAt: Date.now() };
      return colSet('commandsConfig', guildId, entry, 'commandsConfig');
    },

    async update(guildId, partial) {
      const current = await this.get(guildId);
      return this.set(guildId, { ...current, ...partial });
    }
  },

  // 22. Moderation Cases
  modCases: {
    async create(guildId, caseData) {
      const currentCases = await this.list(guildId);
      const nextNumber = currentCases.length + 1;
      const caseId = `CASE-${String(nextNumber).padStart(4, '0')}`;

      const entry = {
        caseId,
        caseNumber: nextNumber,
        guildId,
        targetId: caseData.targetId,
        targetTag: caseData.targetTag || 'Unknown',
        moderatorId: caseData.moderatorId,
        moderatorTag: caseData.moderatorTag || 'Staff',
        action: caseData.action, // 'warn' | 'mute' | 'kick' | 'ban' | 'softban' | 'tempban'
        reason: caseData.reason || 'No reason provided',
        duration: caseData.duration || null,
        active: true,
        createdAt: Date.now()
      };

      const docId = `${guildId}_${caseId}`;
      entry.id = docId;
      await colSet('modCases', docId, entry, 'modCases');
      return entry;
    },

    async list(guildId, limit = 100) {
      const items = await colList('modCases', c => c && c.guildId === guildId, 'modCases');
      return items
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .slice(0, limit);
    }
  },

  // 22. Discord OAuth2 Config (Account Linking + Optional Discord Login)
  oauthConfig: {
    async get() {
      const data = await colGet('oauthConfig', 'global', 'oauthConfig');

      const storedClientId = data?.clientId || '';
      const storedSecretEncrypted = data?.clientSecret || '';
      let decryptedSecret = '';
      if (storedSecretEncrypted) {
        try {
          const { decrypt } = require('./config');
          decryptedSecret = decrypt(storedSecretEncrypted) || '';
        } catch (e) {
          decryptedSecret = '';
        }
      }

      const clientId = storedClientId || process.env.CLIENT_ID || '';
      const clientSecret = decryptedSecret || process.env.CLIENT_SECRET || '';
      const redirectUri = data?.redirectUri || process.env.CALLBACK_URL || '';

      return {
        clientId,
        clientSecret,
        hasSecret: !!clientSecret,
        redirectUri,
        botId: data?.botId || '',
        linkedDiscordId: data?.linkedDiscordId || '',
        linkedDiscordTag: data?.linkedDiscordTag || '',
        isConfigured: !!(clientId && clientSecret),
        updatedAt: data?.updatedAt || null
      };
    },

    async set({ clientId, clientSecret, redirectUri, botId, linkedDiscordId, linkedDiscordTag }) {
      const rawExisting = await colGet('oauthConfig', 'global', 'oauthConfig');
      const current = await this.get();
      const { encrypt } = require('./config');

      let encryptedSecret = '';
      if (clientSecret && clientSecret.trim()) {
        encryptedSecret = encrypt(clientSecret.trim());
      } else if (current.hasSecret && (!clientSecret || clientSecret === '••••••••')) {
        encryptedSecret = rawExisting?.clientSecret || '';
      }

      const sanitized = {
        clientId: clientId !== undefined ? String(clientId).trim() : current.clientId,
        clientSecret: encryptedSecret,
        redirectUri: redirectUri !== undefined ? String(redirectUri).trim() : current.redirectUri,
        botId: botId !== undefined ? String(botId).trim() : current.botId,
        linkedDiscordId: linkedDiscordId !== undefined ? String(linkedDiscordId).trim() : (rawExisting?.linkedDiscordId || ''),
        linkedDiscordTag: linkedDiscordTag !== undefined ? String(linkedDiscordTag).trim() : (rawExisting?.linkedDiscordTag || ''),
        updatedAt: Date.now()
      };

      await colSet('oauthConfig', 'global', sanitized, 'oauthConfig');
      await mirrorSettingSql('oauthConfig', sanitized);

      return {
        clientId: sanitized.clientId,
        hasSecret: !!sanitized.clientSecret,
        redirectUri: sanitized.redirectUri,
        botId: sanitized.botId,
        linkedDiscordId: sanitized.linkedDiscordId,
        linkedDiscordTag: sanitized.linkedDiscordTag,
        isConfigured: !!(sanitized.clientId && sanitized.clientSecret),
        updatedAt: sanitized.updatedAt
      };
    },

    async clear() {
      await colDelete('oauthConfig', 'global', 'oauthConfig');
      return true;
    }
  },

  // 22.1 Persistent Instance Configuration (Branding, Theme, Accent, Discord Meta)
  instanceConfig: {
    async get() {
      const existing = await colGet('instanceConfig', 'global', 'instanceConfig');
      if (existing) return existing;
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          const row = sqliteDb.prepare("SELECT data FROM settings WHERE setting_key IN ('instanceConfig', 'instance', 'branding') LIMIT 1").get();
          if (row) return safeParseJson(row.data);
        } else if (dbDriver === 'postgres' && pgPool) {
          const r = await pgPool.query("SELECT data FROM settings WHERE setting_key IN ('instanceConfig', 'instance', 'branding') LIMIT 1");
          if (r.rows[0]) return safeParseJson(r.rows[0].data);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [rows] = await mysqlPool.query("SELECT data FROM settings WHERE setting_key IN ('instanceConfig', 'instance', 'branding') LIMIT 1");
          if (rows && rows[0]) return safeParseJson(rows[0].data);
        }
      } catch {}
      return null;
    },
    async set(doc) {
      await colSet('instanceConfig', 'global', doc, 'instanceConfig');
      await mirrorSettingSql('instanceConfig', doc);
      return doc;
    }
  },

  // 23. Database Backup & Migration Utility
  backup: {
    async exportData() {
      const data = { ...memoryStore };
      if (dbDriver !== 'local' && dbDriver !== 'unavailable') {
        try {
          let rows = [];
          if (dbDriver === 'sqlite' && sqliteDb) {
            rows = sqliteDb.prepare('SELECT collection_name, doc_id, data FROM shared_collections').all();
          } else if (dbDriver === 'postgres' && pgPool) {
            const res = await pgPool.query('SELECT collection_name, doc_id, data FROM shared_collections');
            rows = res.rows || [];
          } else if (dbDriver === 'mysql' && mysqlPool) {
            const [res] = await mysqlPool.query('SELECT collection_name, doc_id, data FROM shared_collections');
            rows = res || [];
          }
          const exportedCollections = {};
          for (const r of rows) {
            const col = r.collection_name;
            const val = safeParseJson(r.data, r.data);
            if (!exportedCollections[col]) exportedCollections[col] = {};
            exportedCollections[col][r.doc_id] = val;
          }
          for (const [col, mapObj] of Object.entries(exportedCollections)) {
            data[col] = Array.isArray(memoryStore[col]) ? Object.values(mapObj) : mapObj;
          }
        } catch {}
      }
      return {
        version: '2.0.0',
        driver: dbDriver,
        exportedAt: new Date().toISOString(),
        timestamp: Date.now(),
        data
      };
    },

    async importData(imported) {
      if (!imported || typeof imported !== 'object') {
        throw new Error('Invalid backup payload: expected an object.');
      }
      const payload = imported.data && typeof imported.data === 'object' ? imported.data : imported;

      let count = 0;
      for (const [key, value] of Object.entries(payload)) {
        if (value === undefined || value === null) continue;
        memoryStore[key] = value;
        if (dbDriver !== 'local' && dbDriver !== 'unavailable') {
          if (Array.isArray(value)) {
            for (const item of value) {
              const docId = item?.id || item?.ticketId || item?.submissionId || `${key}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              if (item && typeof item === 'object') {
                await colSet(key, String(docId), item, key);
              }
            }
          } else if (typeof value === 'object') {
            if (key === 'botSettings' || key === 'legalDocuments' || key === 'oauthConfig' || key === 'instanceConfig') {
              await colSet(key, 'global', value, key);
            } else {
              for (const [docId, docVal] of Object.entries(value)) {
                await colSet(key, String(docId), docVal, key);
              }
            }
          }
        }
        count++;
      }
      if (dbDriver === 'local') saveLocalStore();
      logger.success('Database backup restored successfully', 'DATABASE');
      return { success: true, count };
    }
  },

  // 24. Essential Staff Management (Base Staff Role, Custom Role Hierarchy, Roster, LOA, Shifts, Audit)
  staffConfig: {
    async get(guildId) {
      const def = {
        guildId,
        enabled: true,
        staffRoleId: '',
        onLeaveRoleId: '',
        logChannelId: '',
        hierarchy: [
          { id: 'admin', name: 'Admin', order: 1, hierarchyLevel: 1, roleId: '' },
          { id: 'moderator', name: 'Moderator', order: 2, hierarchyLevel: 2, roleId: '' },
          { id: 'trial_mod', name: 'Trial Mod', order: 3, hierarchyLevel: 3, roleId: '' }
        ],
        updatedAt: Date.now()
      };
      const existing = await colGet('staffConfig', guildId, 'staffConfig');
      if (existing) {
        return {
          ...def,
          ...existing,
          staffRoleId: existing.staffRoleId || existing.staff_role_id || '',
          hierarchy: Array.isArray(existing.hierarchy) && existing.hierarchy.length > 0
            ? existing.hierarchy.sort((a, b) => (a.hierarchyLevel || a.order || 1) - (b.hierarchyLevel || b.order || 1))
            : def.hierarchy
        };
      }
      return def;
    },

    async set(guildId, data) {
      const current = await this.get(guildId);
      const updated = {
        ...current,
        ...data,
        guildId,
        staffRoleId: data.staffRoleId !== undefined ? String(data.staffRoleId || '').trim() : (current.staffRoleId || ''),
        updatedAt: Date.now()
      };
      await colSet('staffConfig', guildId, updated, 'staffConfig');

      try {
        if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query(
            'INSERT INTO staff_config (guild_id, staff_role_id, data, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (guild_id) DO UPDATE SET staff_role_id = $2, data = $3, updated_at = $4',
            [guildId, updated.staffRoleId, updated, updated.updatedAt]
          );
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query(
            'INSERT INTO staff_config (guild_id, staff_role_id, data, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE staff_role_id = VALUES(staff_role_id), data = VALUES(data), updated_at = VALUES(updated_at)',
            [guildId, updated.staffRoleId, JSON.stringify(updated), updated.updatedAt]
          );
        } else if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare(
            'INSERT INTO staff_config (guild_id, staff_role_id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET staff_role_id = excluded.staff_role_id, data = excluded.data, updated_at = excluded.updated_at'
          ).run(guildId, updated.staffRoleId, JSON.stringify(updated), updated.updatedAt);
        }
      } catch {}

      return updated;
    }
  },

  // 24b. Custom Staff Role Hierarchy (guild_staff_hierarchy SQL table, hierarchy_level 1 = highest)
  staffHierarchy: {
    async list(guildId) {
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at FROM guild_staff_hierarchy WHERE guild_id = ? ORDER BY hierarchy_level ASC, created_at ASC').all(guildId);
        } else if (dbDriver === 'postgres' && pgPool) {
          const r = await pgPool.query('SELECT id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at FROM guild_staff_hierarchy WHERE guild_id = $1 ORDER BY hierarchy_level ASC, created_at ASC', [guildId]);
          rows = r.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [r] = await mysqlPool.query('SELECT id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at FROM guild_staff_hierarchy WHERE guild_id = ? ORDER BY hierarchy_level ASC, created_at ASC', [guildId]);
          rows = r || [];
        } else {
          rows = (memoryStore.guildStaffHierarchy?.[guildId] || []).slice().sort((a, b) => (a.hierarchy_level || 1) - (b.hierarchy_level || 1));
        }
      } catch {}

      if (rows && rows.length > 0) {
        return rows.map((r, idx) => ({
          id: r.id,
          guildId: r.guild_id || r.guildId || guildId,
          roleId: r.role_id || r.roleId || '',
          rankTitle: r.rank_title || r.rankTitle || 'Staff',
          hierarchyLevel: Number(r.hierarchy_level || r.hierarchyLevel || (idx + 1)),
          permissions: Array.isArray(r.permissions_json) ? r.permissions_json : (Array.isArray(r.permissions) ? r.permissions : (safeParseJson(r.permissions_json, []) || [])),
          createdAt: Number(r.created_at || r.createdAt || Date.now())
        })).sort((a, b) => a.hierarchyLevel - b.hierarchyLevel);
      }

      // Bootstrap seamlessly from existing staffConfig.hierarchy if table is empty
      const cfg = await db.staffConfig.get(guildId);
      const seeded = (cfg.hierarchy || []).filter(t => t.roleId || t.name);
      if (seeded.length > 0) {
        const mapped = seeded.map((t, idx) => ({
          id: t.id || `hier_${guildId}_${idx + 1}`,
          guildId,
          roleId: t.roleId || '',
          rankTitle: t.name || `Tier ${idx + 1}`,
          hierarchyLevel: Number(t.hierarchyLevel || t.order || (idx + 1)),
          permissions: Array.isArray(t.permissions) ? t.permissions : [],
          createdAt: Date.now()
        })).sort((a, b) => a.hierarchyLevel - b.hierarchyLevel);
        return this.replaceAll(guildId, mapped);
      }
      return [];
    },

    async replaceAll(guildId, items = []) {
      const normalized = items
        .slice()
        .sort((a, b) => Number(a.hierarchyLevel || 999) - Number(b.hierarchyLevel || 999))
        .map((item, idx) => ({
          id: item.id || `hier_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 5)}`,
          guildId,
          roleId: String(item.roleId || '').trim(),
          rankTitle: String(item.rankTitle || 'Staff').trim() || 'Staff',
          hierarchyLevel: idx + 1, // Strict 1..N re-indexing (1 = highest)
          permissions: Array.isArray(item.permissions) ? item.permissions : [],
          createdAt: Number(item.createdAt || Date.now())
        }));

      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          sqliteDb.prepare('DELETE FROM guild_staff_hierarchy WHERE guild_id = ?').run(guildId);
          const stmt = sqliteDb.prepare('INSERT INTO guild_staff_hierarchy (id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
          for (const it of normalized) {
            stmt.run(it.id, guildId, it.roleId, it.rankTitle, it.hierarchyLevel, JSON.stringify(it.permissions), it.createdAt);
          }
        } else if (dbDriver === 'postgres' && pgPool) {
          await pgPool.query('DELETE FROM guild_staff_hierarchy WHERE guild_id = $1', [guildId]);
          for (const it of normalized) {
            await pgPool.query(
              'INSERT INTO guild_staff_hierarchy (id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
              [it.id, guildId, it.roleId, it.rankTitle, it.hierarchyLevel, JSON.stringify(it.permissions), it.createdAt]
            );
          }
        } else if (dbDriver === 'mysql' && mysqlPool) {
          await mysqlPool.query('DELETE FROM guild_staff_hierarchy WHERE guild_id = ?', [guildId]);
          for (const it of normalized) {
            await mysqlPool.query(
              'INSERT INTO guild_staff_hierarchy (id, guild_id, role_id, rank_title, hierarchy_level, permissions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
              [it.id, guildId, it.roleId, it.rankTitle, it.hierarchyLevel, JSON.stringify(it.permissions), it.createdAt]
            );
          }
        }
      } catch {}

      if (!memoryStore.guildStaffHierarchy) memoryStore.guildStaffHierarchy = {};
      memoryStore.guildStaffHierarchy[guildId] = normalized.map(it => ({
        id: it.id,
        guild_id: guildId,
        role_id: it.roleId,
        rank_title: it.rankTitle,
        hierarchy_level: it.hierarchyLevel,
        permissions_json: it.permissions,
        created_at: it.createdAt
      }));
      if (dbDriver === 'local') saveLocalStore();

      // Keep staffConfig.hierarchy synchronized
      await db.staffConfig.set(guildId, {
        hierarchy: normalized.map(it => ({
          id: it.id,
          name: it.rankTitle,
          roleId: it.roleId,
          hierarchyLevel: it.hierarchyLevel,
          order: it.hierarchyLevel,
          permissions: it.permissions
        }))
      });

      return normalized;
    },

    async add(guildId, { roleId, rankTitle, hierarchyLevel = null, permissions = [] }) {
      const current = await this.list(guildId);
      const targetPos = hierarchyLevel != null ? Math.max(1, Math.min(current.length + 1, parseInt(hierarchyLevel, 10) || (current.length + 1))) : (current.length + 1);
      const created = {
        id: `hier_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        guildId,
        roleId: String(roleId || '').trim(),
        rankTitle: String(rankTitle || 'Staff').trim(),
        hierarchyLevel: targetPos - 0.5,
        permissions: Array.isArray(permissions) ? permissions : [],
        createdAt: Date.now()
      };
      return this.replaceAll(guildId, [...current, created]);
    },

    async update(guildId, id, { roleId, rankTitle, hierarchyLevel, permissions }) {
      const current = await this.list(guildId);
      const targetIdx = current.findIndex(t => t.id === id);
      if (targetIdx === -1) return null;

      const item = { ...current[targetIdx] };
      if (roleId !== undefined) item.roleId = String(roleId).trim();
      if (rankTitle !== undefined) item.rankTitle = String(rankTitle).trim() || item.rankTitle;
      if (Array.isArray(permissions)) item.permissions = permissions;

      const remaining = current.filter(t => t.id !== id);
      if (hierarchyLevel !== undefined && hierarchyLevel !== null && hierarchyLevel !== '') {
        const clamped = Math.max(1, Math.min(current.length, parseInt(hierarchyLevel, 10) || item.hierarchyLevel));
        remaining.splice(clamped - 1, 0, item);
        return this.replaceAll(guildId, remaining.map((r, i) => ({ ...r, hierarchyLevel: i + 1 })));
      }
      remaining.splice(targetIdx, 0, item);
      return this.replaceAll(guildId, remaining);
    },

    async move(guildId, id, direction) {
      const current = await this.list(guildId);
      const idx = current.findIndex(t => t.id === id);
      if (idx === -1) return current;
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= current.length) return current;
      const copy = [...current];
      const temp = copy[idx];
      copy[idx] = copy[swapIdx];
      copy[swapIdx] = temp;
      return this.replaceAll(guildId, copy.map((r, i) => ({ ...r, hierarchyLevel: i + 1 })));
    },

    async delete(guildId, id) {
      const current = await this.list(guildId);
      return this.replaceAll(guildId, current.filter(t => t.id !== id));
    }
  },

  // 25. Premium Mode / License Check (ENV OMNIBOTS_PREMIUM=true or Guild is_premium toggle)
  premiumStatus: {
    async isActive(guildId = null) {
      if (String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true') {
        return true;
      }
      if (guildId) {
        const g = await db.guilds.get(guildId).catch(() => null);
        if (g && (g.is_premium === true || g.isPremium === true)) return true;
      }
      return false;
    },
    async setGuildPremium(guildId, enabled) {
      return db.guilds.update(guildId, { is_premium: Boolean(enabled), isPremium: Boolean(enabled) });
    }
  },

  staffLeaves: {
    async create(record) {
      const id = record.id || `loa_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const entry = {
        id,
        guildId: record.guildId,
        userId: record.userId,
        userTag: record.userTag || 'Staff Member',
        durationStr: record.durationStr || '1d',
        durationMs: Number(record.durationMs) || 86400000,
        reason: record.reason || 'Personal leave',
        status: record.status || 'pending', // pending | approved | denied | expired | cancelled
        requestedAt: record.requestedAt || Date.now(),
        startsAt: record.startsAt || null,
        expiresAt: record.expiresAt || null,
        reviewedBy: record.reviewedBy || null,
        reviewedByTag: record.reviewedByTag || null,
        reviewedAt: record.reviewedAt || null,
        roleAssigned: Boolean(record.roleAssigned),
        roleRemoved: Boolean(record.roleRemoved)
      };
      return colSet('staffLeaves', id, entry, 'staffLeaves');
    },

    async get(id) {
      return colGet('staffLeaves', id, 'staffLeaves');
    },

    async list(guildId, status = null) {
      const items = await colList('staffLeaves', i => (!guildId || i.guildId === guildId) && (!status || i.status === status), 'staffLeaves');
      return items.sort((a, b) => (b.requestedAt || 0) - (a.requestedAt || 0));
    },

    async listAllActiveApproved() {
      return colList('staffLeaves', i => i.status === 'approved' && !i.roleRemoved, 'staffLeaves');
    },

    async update(id, partial) {
      const current = await this.get(id);
      if (!current) return null;
      return colSet('staffLeaves', id, { ...current, ...partial }, 'staffLeaves');
    },

    async delete(id) {
      return colDelete('staffLeaves', id, 'staffLeaves');
    }
  },

  staffShifts: {
    async start(guildId, userId, userTag = 'Staff Member') {
      const active = await this.getActive(guildId, userId);
      if (active) return { alreadyActive: true, shift: active };
      const id = `shift_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const entry = {
        id,
        guildId,
        userId,
        userTag,
        status: 'active',
        startedAt: Date.now(),
        endedAt: null,
        durationMs: 0
      };
      await colSet('staffShifts', id, entry, 'staffShifts');
      return { alreadyActive: false, shift: entry };
    },

    async end(guildId, userId) {
      const active = await this.getActive(guildId, userId);
      if (!active) return null;
      const endedAt = Date.now();
      const durationMs = Math.max(1000, endedAt - (active.startedAt || endedAt));
      const updated = {
        ...active,
        status: 'completed',
        endedAt,
        durationMs
      };
      return colSet('staffShifts', active.id, updated, 'staffShifts');
    },

    async getActive(guildId, userId) {
      const items = await colList('staffShifts', s => s.guildId === guildId && s.userId === userId && s.status === 'active', 'staffShifts');
      return items[0] || null;
    },

    async list(guildId, limit = 100) {
      const items = await colList('staffShifts', s => s.guildId === guildId, 'staffShifts');
      return items.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, limit);
    }
  },

  staffActions: {
    async log(record) {
      const id = record.id || `sact_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const entry = {
        id,
        guildId: record.guildId,
        actionType: record.actionType || 'ACTION',
        actorId: record.actorId || '',
        actorTag: record.actorTag || 'System',
        targetId: record.targetId || '',
        targetTag: record.targetTag || '',
        details: record.details || '',
        oldRole: record.oldRole || '',
        newRole: record.newRole || '',
        timestamp: record.timestamp || Date.now()
      };
      return colSet('staffActions', id, entry, 'staffActions');
    },

    async list(guildId, limit = 100) {
      const items = await colList('staffActions', a => a.guildId === guildId, 'staffActions');
      return items.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, limit);
    }
  },

  // 25. Silent Probation Gate
  probationConfig: {
    async get(guildId) {
      const def = {
        guildId,
        enabled: false,
        messageThreshold: 5,
        durationHours: 24,
        holdLinks: true,
        holdEveryone: true,
        antiRaidBurst: true,
        quarantineRoleId: '',
        quarantineTimeoutMinutes: 60,
        logChannelId: '',
        updatedAt: Date.now()
      };
      const existing = await colGet('probationConfig', guildId, 'probationConfig');
      return existing ? { ...def, ...existing } : def;
    },

    async set(guildId, data) {
      const current = await this.get(guildId);
      const updated = {
        ...current,
        ...data,
        guildId,
        messageThreshold: Math.max(1, parseInt(data.messageThreshold ?? current.messageThreshold, 10) || 5),
        durationHours: Math.max(1, parseInt(data.durationHours ?? current.durationHours, 10) || 24),
        quarantineTimeoutMinutes: Math.max(1, parseInt(data.quarantineTimeoutMinutes ?? current.quarantineTimeoutMinutes, 10) || 60),
        updatedAt: Date.now()
      };
      return colSet('probationConfig', guildId, updated, 'probationConfig');
    }
  },

  probationState: {
    async get(guildId, userId) {
      return colGet('probationState', `${guildId}_${userId}`, 'probationState');
    },

    async set(guildId, userId, data) {
      const id = `${guildId}_${userId}`;
      const existing = (await this.get(guildId, userId)) || {};
      const entry = {
        id,
        guildId,
        userId,
        userTag: data.userTag || existing.userTag || 'Member',
        joinedAt: data.joinedAt || existing.joinedAt || Date.now(),
        expiresAt: data.expiresAt || existing.expiresAt || (Date.now() + 24 * 3600000),
        messagesSent: data.messagesSent !== undefined ? data.messagesSent : (existing.messagesSent || 0),
        graduated: data.graduated !== undefined ? Boolean(data.graduated) : Boolean(existing.graduated),
        quarantined: data.quarantined !== undefined ? Boolean(data.quarantined) : Boolean(existing.quarantined),
        quarantineReason: data.quarantineReason !== undefined ? data.quarantineReason : (existing.quarantineReason || ''),
        recentChannels: Array.isArray(data.recentChannels) ? data.recentChannels : (existing.recentChannels || []),
        updatedAt: Date.now()
      };
      return colSet('probationState', id, entry, 'probationState');
    },

    async listActive(guildId) {
      const now = Date.now();
      const items = await colList('probationState', s => s.guildId === guildId && !s.graduated && (s.expiresAt > now || s.quarantined), 'probationState');
      return items.sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0));
    }
  },

  probationQueue: {
    async add(record) {
      const id = record.id || `prob_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const entry = {
        id,
        guildId: record.guildId,
        userId: record.userId,
        userTag: record.userTag || 'Unknown User',
        channelId: record.channelId || '',
        channelName: record.channelName || 'unknown',
        content: record.content || '',
        triggerType: record.triggerType || 'external_link',
        status: record.status || 'pending', // pending | approved | dismissed
        createdAt: record.createdAt || Date.now(),
        reviewedBy: record.reviewedBy || null,
        reviewedAt: record.reviewedAt || null
      };
      return colSet('probationQueue', id, entry, 'probationQueue');
    },

    async get(id) {
      return colGet('probationQueue', id, 'probationQueue');
    },

    async list(guildId, status = null) {
      const items = await colList('probationQueue', q => q.guildId === guildId && (!status || q.status === status), 'probationQueue');
      return items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async update(id, partial) {
      const current = await this.get(id);
      if (!current) return null;
      return colSet('probationQueue', id, { ...current, ...partial }, 'probationQueue');
    },

    async delete(id) {
      return colDelete('probationQueue', id, 'probationQueue');
    }
  },

  // 26. Multi-Platform Social Post & Live Stream Notifications
  socialAlerts: {
    _normalize(row) {
      if (!row) return null;
      let embedConfig = {};
      const rawEmbedCfg = row.embed_config_json ?? row.embedConfig;
      if (rawEmbedCfg && typeof rawEmbedCfg === 'object') embedConfig = rawEmbedCfg;
      else if (typeof rawEmbedCfg === 'string' && rawEmbedCfg.trim()) {
        try { embedConfig = JSON.parse(rawEmbedCfg) || {}; } catch { embedConfig = {}; }
      }
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        platform: String(row.platform || 'youtube').toLowerCase(),
        creatorIdentifier: String(row.creator_identifier ?? row.creatorIdentifier ?? ''),
        creatorName: String(row.creator_name ?? row.creatorName ?? ''),
        targetChannelId: String(row.target_channel_id ?? row.targetChannelId ?? ''),
        pingRoleId: String(row.ping_role_id ?? row.pingRoleId ?? ''),
        customMessage: String(row.custom_message ?? row.customMessage ?? ''),
        alertTypes: String(row.alert_types ?? row.alertTypes ?? 'all') === 'live_only' ? 'live_only' : 'all',
        lastItemId: String(row.last_item_id ?? row.lastItemId ?? ''),
        isLive: Boolean(Number(row.is_live ?? row.isLive ?? 0) === 1 || row.is_live === true || row.isLive === true),
        enabled: row.enabled === undefined ? true : Boolean(Number(row.enabled) === 1 || row.enabled === true),
        customEmbedColor: String(row.custom_embed_color ?? row.customEmbedColor ?? ''),
        customBrandTitle: String(row.custom_brand_title ?? row.customBrandTitle ?? ''),
        embedConfig,
        lastCheckedAt: Number(row.last_checked_at ?? row.lastCheckedAt ?? 0),
        lastError: String(row.last_error ?? row.lastError ?? ''),
        createdAt: Number(row.created_at ?? row.createdAt ?? Date.now())
      };
    },

    async list(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT * FROM guild_social_alerts WHERE guild_id = ? ORDER BY created_at DESC').all(String(guildId));
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_social_alerts WHERE guild_id = $1 ORDER BY created_at DESC', [String(guildId)]);
          rows = res.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_social_alerts WHERE guild_id = ? ORDER BY created_at DESC', [String(guildId)]);
          rows = res || [];
        } else {
          rows = (memoryStore.socialAlerts || []).filter(r => (r.guild_id || r.guildId) === String(guildId));
        }
      } catch (err) {
        logger.error(`socialAlerts.list failed (${err.message})`, err, 'DATABASE');
        if (dbDriver !== 'local') throw err;
        rows = (memoryStore.socialAlerts || []).filter(r => (r.guild_id || r.guildId) === String(guildId));
      }
      return rows.map(r => this._normalize(r)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async listAllEnabled() {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT * FROM guild_social_alerts WHERE enabled = 1 ORDER BY created_at ASC').all();
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_social_alerts WHERE enabled = TRUE ORDER BY created_at ASC');
          rows = res.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_social_alerts WHERE enabled = 1 ORDER BY created_at ASC');
          rows = res || [];
        } else {
          rows = (memoryStore.socialAlerts || []).filter(r => r.enabled !== false && r.enabled !== 0);
        }
      } catch (err) {
        logger.error(`socialAlerts.listAllEnabled failed (${err.message})`, err, 'DATABASE');
        if (dbDriver !== 'local') throw err;
        rows = (memoryStore.socialAlerts || []).filter(r => r.enabled !== false && r.enabled !== 0);
      }
      return rows.map(r => this._normalize(r));
    },

    async countEnabled(guildId) {
      const list = await this.list(guildId);
      return list.filter(a => a.enabled).length;
    },

    async get(id) {
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          const row = sqliteDb.prepare('SELECT * FROM guild_social_alerts WHERE id = ?').get(String(id));
          return this._normalize(row);
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_social_alerts WHERE id = $1', [String(id)]);
          return this._normalize(res.rows[0] || null);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_social_alerts WHERE id = ?', [String(id)]);
          return this._normalize((res && res[0]) || null);
        }
      } catch {}
      const found = (memoryStore.socialAlerts || []).find(r => String(r.id) === String(id));
      return this._normalize(found || null);
    },

    async create(record) {
      const id = record.id || `salert_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const entry = this._normalize({
        ...record,
        id,
        createdAt: record.createdAt || Date.now()
      });

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO guild_social_alerts (
            id, guild_id, platform, creator_identifier, creator_name, target_channel_id,
            ping_role_id, custom_message, alert_types, last_item_id, is_live, enabled,
            custom_embed_color, custom_brand_title, embed_config_json, last_checked_at, last_error, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          entry.id, entry.guildId, entry.platform, entry.creatorIdentifier, entry.creatorName,
          entry.targetChannelId, entry.pingRoleId, entry.customMessage, entry.alertTypes,
          entry.lastItemId, entry.isLive ? 1 : 0, entry.enabled ? 1 : 0,
          entry.customEmbedColor, entry.customBrandTitle, JSON.stringify(entry.embedConfig || {}),
          entry.lastCheckedAt, entry.lastError, entry.createdAt
        );
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO guild_social_alerts (
            id, guild_id, platform, creator_identifier, creator_name, target_channel_id,
            ping_role_id, custom_message, alert_types, last_item_id, is_live, enabled,
            custom_embed_color, custom_brand_title, embed_config_json, last_checked_at, last_error, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        `, [
          entry.id, entry.guildId, entry.platform, entry.creatorIdentifier, entry.creatorName,
          entry.targetChannelId, entry.pingRoleId, entry.customMessage, entry.alertTypes,
          entry.lastItemId, entry.isLive, entry.enabled,
          entry.customEmbedColor, entry.customBrandTitle, JSON.stringify(entry.embedConfig || {}),
          entry.lastCheckedAt, entry.lastError, entry.createdAt
        ]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO guild_social_alerts (
            id, guild_id, platform, creator_identifier, creator_name, target_channel_id,
            ping_role_id, custom_message, alert_types, last_item_id, is_live, enabled,
            custom_embed_color, custom_brand_title, embed_config_json, last_checked_at, last_error, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `, [
          entry.id, entry.guildId, entry.platform, entry.creatorIdentifier, entry.creatorName,
          entry.targetChannelId, entry.pingRoleId, entry.customMessage, entry.alertTypes,
          entry.lastItemId, entry.isLive ? 1 : 0, entry.enabled ? 1 : 0,
          entry.customEmbedColor, entry.customBrandTitle, JSON.stringify(entry.embedConfig || {}),
          entry.lastCheckedAt, entry.lastError, entry.createdAt
        ]);
      }

      if (!memoryStore.socialAlerts) memoryStore.socialAlerts = [];
      memoryStore.socialAlerts = [
        entry,
        ...memoryStore.socialAlerts.filter(r => String(r.id) !== entry.id)
      ];
      if (dbDriver === 'local') saveLocalStore();
      return entry;
    },

    async update(id, partial) {
      const current = await this.get(id);
      if (!current) return null;
      const merged = this._normalize({ ...current, ...partial, id: current.id, guildId: current.guildId });

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          UPDATE guild_social_alerts SET
            platform = ?, creator_identifier = ?, creator_name = ?, target_channel_id = ?,
            ping_role_id = ?, custom_message = ?, alert_types = ?, last_item_id = ?,
            is_live = ?, enabled = ?, custom_embed_color = ?, custom_brand_title = ?,
            embed_config_json = ?, last_checked_at = ?, last_error = ?
          WHERE id = ?
        `).run(
          merged.platform, merged.creatorIdentifier, merged.creatorName, merged.targetChannelId,
          merged.pingRoleId, merged.customMessage, merged.alertTypes, merged.lastItemId,
          merged.isLive ? 1 : 0, merged.enabled ? 1 : 0, merged.customEmbedColor, merged.customBrandTitle,
          JSON.stringify(merged.embedConfig || {}), merged.lastCheckedAt, merged.lastError, merged.id
        );
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          UPDATE guild_social_alerts SET
            platform = $1, creator_identifier = $2, creator_name = $3, target_channel_id = $4,
            ping_role_id = $5, custom_message = $6, alert_types = $7, last_item_id = $8,
            is_live = $9, enabled = $10, custom_embed_color = $11, custom_brand_title = $12,
            embed_config_json = $13, last_checked_at = $14, last_error = $15
          WHERE id = $16
        `, [
          merged.platform, merged.creatorIdentifier, merged.creatorName, merged.targetChannelId,
          merged.pingRoleId, merged.customMessage, merged.alertTypes, merged.lastItemId,
          merged.isLive, merged.enabled, merged.customEmbedColor, merged.customBrandTitle,
          JSON.stringify(merged.embedConfig || {}), merged.lastCheckedAt, merged.lastError, merged.id
        ]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          UPDATE guild_social_alerts SET
            platform = ?, creator_identifier = ?, creator_name = ?, target_channel_id = ?,
            ping_role_id = ?, custom_message = ?, alert_types = ?, last_item_id = ?,
            is_live = ?, enabled = ?, custom_embed_color = ?, custom_brand_title = ?,
            embed_config_json = ?, last_checked_at = ?, last_error = ?
          WHERE id = ?
        `, [
          merged.platform, merged.creatorIdentifier, merged.creatorName, merged.targetChannelId,
          merged.pingRoleId, merged.customMessage, merged.alertTypes, merged.lastItemId,
          merged.isLive ? 1 : 0, merged.enabled ? 1 : 0, merged.customEmbedColor, merged.customBrandTitle,
          JSON.stringify(merged.embedConfig || {}), merged.lastCheckedAt, merged.lastError, merged.id
        ]);
      }

      if (!memoryStore.socialAlerts) memoryStore.socialAlerts = [];
      const idx = memoryStore.socialAlerts.findIndex(r => String(r.id) === String(id));
      if (idx >= 0) memoryStore.socialAlerts[idx] = merged;
      else memoryStore.socialAlerts.unshift(merged);
      if (dbDriver === 'local') saveLocalStore();
      return merged;
    },

    async delete(id) {
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM guild_social_alerts WHERE id = ?').run(String(id));
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM guild_social_alerts WHERE id = $1', [String(id)]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM guild_social_alerts WHERE id = ?', [String(id)]);
      }
      if (memoryStore.socialAlerts) {
        memoryStore.socialAlerts = memoryStore.socialAlerts.filter(r => String(r.id) !== String(id));
      }
      if (dbDriver === 'local') saveLocalStore();
      return true;
    }
  },

  // 27. Granular Audit & Event Log Configs (guild_log_configs)
  logConfigs: {
    _normalize(row) {
      if (!row) return null;
      return {
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        eventKey: String(row.event_key ?? row.eventKey ?? ''),
        enabled: Boolean(Number(row.enabled ?? 0) === 1 || row.enabled === true),
        channelId: String(row.channel_id ?? row.channelId ?? ''),
        updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0)
      };
    },

    async list(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT * FROM guild_log_configs WHERE guild_id = ?').all(gid);
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_log_configs WHERE guild_id = $1', [gid]);
          rows = res.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_log_configs WHERE guild_id = ?', [gid]);
          rows = res || [];
        } else {
          rows = Object.values(memoryStore.logConfigs?.[gid] || {});
        }
      } catch (err) {
        logger.error(`logConfigs.list failed (${err.message})`, err, 'DATABASE');
        if (dbDriver !== 'local') throw err;
        rows = Object.values(memoryStore.logConfigs?.[gid] || {});
      }
      return rows.map(r => this._normalize(r));
    },

    async getMap(guildId) {
      const items = await this.list(guildId);
      const map = {};
      for (const item of items) {
        map[item.eventKey] = item;
      }
      return map;
    },

    async get(guildId, eventKey) {
      const gid = String(guildId);
      const key = String(eventKey);
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          const row = sqliteDb.prepare('SELECT * FROM guild_log_configs WHERE guild_id = ? AND event_key = ?').get(gid, key);
          return this._normalize(row);
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_log_configs WHERE guild_id = $1 AND event_key = $2', [gid, key]);
          return this._normalize(res.rows[0] || null);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_log_configs WHERE guild_id = ? AND event_key = ?', [gid, key]);
          return this._normalize((res && res[0]) || null);
        }
      } catch {}
      const cached = memoryStore.logConfigs?.[gid]?.[key] || null;
      return this._normalize(cached);
    },

    async upsert(guildId, eventKey, { enabled = false, channelId = '' } = {}) {
      const gid = String(guildId);
      const key = String(eventKey);
      const now = Date.now();
      const entry = {
        guildId: gid,
        eventKey: key,
        enabled: Boolean(enabled),
        channelId: String(channelId || '').trim(),
        updatedAt: now
      };

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO guild_log_configs (guild_id, event_key, enabled, channel_id, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(guild_id, event_key) DO UPDATE SET
            enabled = excluded.enabled,
            channel_id = excluded.channel_id,
            updated_at = excluded.updated_at
        `).run(gid, key, entry.enabled ? 1 : 0, entry.channelId, now);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO guild_log_configs (guild_id, event_key, enabled, channel_id, updated_at)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (guild_id, event_key) DO UPDATE SET
            enabled = $3,
            channel_id = $4,
            updated_at = $5
        `, [gid, key, entry.enabled, entry.channelId, now]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO guild_log_configs (guild_id, event_key, enabled, channel_id, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            enabled = VALUES(enabled),
            channel_id = VALUES(channel_id),
            updated_at = VALUES(updated_at)
        `, [gid, key, entry.enabled ? 1 : 0, entry.channelId, now]);
      }

      if (!memoryStore.logConfigs) memoryStore.logConfigs = {};
      if (!memoryStore.logConfigs[gid]) memoryStore.logConfigs[gid] = {};
      memoryStore.logConfigs[gid][key] = entry;
      if (dbDriver === 'local') saveLocalStore();
      return entry;
    },

    async bulkSave(guildId, entries = []) {
      const results = [];
      for (const e of entries) {
        if (!e || !e.eventKey) continue;
        results.push(await this.upsert(guildId, e.eventKey, {
          enabled: Boolean(e.enabled),
          channelId: e.channelId || ''
        }));
      }
      return results;
    },

    async applyDefaultChannel(guildId, channelId, eventKeys = []) {
      const existingMap = await this.getMap(guildId);
      const targetChannel = String(channelId || '').trim();
      const results = [];
      for (const key of eventKeys) {
        const cur = existingMap[key];
        results.push(await this.upsert(guildId, key, {
          enabled: cur ? cur.enabled : false,
          channelId: targetChannel
        }));
      }
      return results;
    }
  },

  // 28. AutoRole Rules (guild_autoroles across SQLite, PostgreSQL & MySQL)
  autoroles: {
    _normalize(row) {
      if (!row) return null;
      const t = String(row.target_type ?? row.targetType ?? 'humans').toLowerCase();
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        roleId: String(row.role_id ?? row.roleId ?? ''),
        targetType: ['humans', 'bots', 'all'].includes(t) ? t : 'humans',
        delaySeconds: Math.max(0, Math.min(3600, parseInt(row.delay_seconds ?? row.delaySeconds ?? 0, 10) || 0)),
        enabled: row.enabled === undefined ? true : Boolean(Number(row.enabled) === 1 || row.enabled === true),
        createdAt: Number(row.created_at ?? row.createdAt ?? Date.now()),
        updatedAt: Number(row.updated_at ?? row.updatedAt ?? Date.now())
      };
    },

    async list(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT * FROM guild_autoroles WHERE guild_id = ? ORDER BY created_at DESC').all(String(guildId));
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_autoroles WHERE guild_id = $1 ORDER BY created_at DESC', [String(guildId)]);
          rows = res.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_autoroles WHERE guild_id = ? ORDER BY created_at DESC', [String(guildId)]);
          rows = res || [];
        } else {
          rows = (memoryStore.autoroles || []).filter(r => (r.guild_id || r.guildId) === String(guildId));
        }
      } catch (err) {
        logger.error(`autoroles.list failed (${err.message})`, err, 'DATABASE');
        if (dbDriver !== 'local') throw err;
        rows = (memoryStore.autoroles || []).filter(r => (r.guild_id || r.guildId) === String(guildId));
      }
      return rows.map(r => this._normalize(r)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    },

    async listActive(guildId) {
      const all = await this.list(guildId);
      return all.filter(r => r.enabled);
    },

    async get(id) {
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          return this._normalize(sqliteDb.prepare('SELECT * FROM guild_autoroles WHERE id = ?').get(String(id)));
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM guild_autoroles WHERE id = $1', [String(id)]);
          return this._normalize(res.rows[0] || null);
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM guild_autoroles WHERE id = ?', [String(id)]);
          return this._normalize((res && res[0]) || null);
        }
      } catch {}
      return this._normalize((memoryStore.autoroles || []).find(r => String(r.id) === String(id)) || null);
    },

    async create(record) {
      const now = Date.now();
      const id = record.id || `ar_${now}_${Math.random().toString(36).substring(2, 7)}`;
      const entry = this._normalize({ ...record, id, createdAt: record.createdAt || now, updatedAt: now });

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO guild_autoroles (id, guild_id, role_id, target_type, delay_seconds, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(entry.id, entry.guildId, entry.roleId, entry.targetType, entry.delaySeconds, entry.enabled ? 1 : 0, entry.createdAt, entry.updatedAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO guild_autoroles (id, guild_id, role_id, target_type, delay_seconds, enabled, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [entry.id, entry.guildId, entry.roleId, entry.targetType, entry.delaySeconds, entry.enabled, entry.createdAt, entry.updatedAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO guild_autoroles (id, guild_id, role_id, target_type, delay_seconds, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)
        `, [entry.id, entry.guildId, entry.roleId, entry.targetType, entry.delaySeconds, entry.enabled ? 1 : 0, entry.createdAt, entry.updatedAt]);
      }

      if (!memoryStore.autoroles) memoryStore.autoroles = [];
      memoryStore.autoroles = [entry, ...memoryStore.autoroles.filter(r => String(r.id) !== entry.id)];
      if (dbDriver === 'local') saveLocalStore();
      return entry;
    },

    async update(id, partial) {
      const current = await this.get(id);
      if (!current) return null;
      const merged = this._normalize({ ...current, ...partial, id: current.id, guildId: current.guildId, updatedAt: Date.now() });

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          UPDATE guild_autoroles SET role_id = ?, target_type = ?, delay_seconds = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `).run(merged.roleId, merged.targetType, merged.delaySeconds, merged.enabled ? 1 : 0, merged.updatedAt, merged.id);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          UPDATE guild_autoroles SET role_id = $1, target_type = $2, delay_seconds = $3, enabled = $4, updated_at = $5
          WHERE id = $6
        `, [merged.roleId, merged.targetType, merged.delaySeconds, merged.enabled, merged.updatedAt, merged.id]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          UPDATE guild_autoroles SET role_id = ?, target_type = ?, delay_seconds = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `, [merged.roleId, merged.targetType, merged.delaySeconds, merged.enabled ? 1 : 0, merged.updatedAt, merged.id]);
      }

      if (!memoryStore.autoroles) memoryStore.autoroles = [];
      const idx = memoryStore.autoroles.findIndex(r => String(r.id) === String(id));
      if (idx >= 0) memoryStore.autoroles[idx] = merged;
      else memoryStore.autoroles.unshift(merged);
      if (dbDriver === 'local') saveLocalStore();
      return merged;
    },

    async delete(id) {
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM guild_autoroles WHERE id = ?').run(String(id));
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM guild_autoroles WHERE id = $1', [String(id)]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM guild_autoroles WHERE id = ?', [String(id)]);
      }
      if (memoryStore.autoroles) {
        memoryStore.autoroles = memoryStore.autoroles.filter(r => String(r.id) !== String(id));
      }
      if (dbDriver === 'local') saveLocalStore();
      return true;
    }
  },

  // 29. Saved Embeds Library (Premium Only — saved_embeds across SQLite, PostgreSQL & MySQL)
  savedEmbeds: {
    _normalize(row) {
      if (!row) return null;
      let embedObj = row.embed_json ?? row.embedJson ?? row.embed ?? {};
      if (typeof embedObj === 'string') {
        try { embedObj = JSON.parse(embedObj); } catch { embedObj = {}; }
      }
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        name: String(row.name || 'Untitled Embed').trim().slice(0, 120),
        embed: (embedObj && typeof embedObj === 'object') ? embedObj : {},
        lastChannelId: String(row.last_channel_id ?? row.lastChannelId ?? ''),
        lastMessageId: String(row.last_message_id ?? row.lastMessageId ?? ''),
        createdBy: String(row.created_by ?? row.createdBy ?? ''),
        createdAt: Number(row.created_at ?? row.createdAt ?? Date.now()),
        updatedAt: Number(row.updated_at ?? row.updatedAt ?? Date.now())
      };
    },

    async list(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      let rows = [];
      try {
        if (dbDriver === 'sqlite' && sqliteDb) {
          rows = sqliteDb.prepare('SELECT * FROM saved_embeds WHERE guild_id = ? ORDER BY updated_at DESC').all(gid);
        } else if (dbDriver === 'postgres' && pgPool) {
          const res = await pgPool.query('SELECT * FROM saved_embeds WHERE guild_id = $1 ORDER BY updated_at DESC', [gid]);
          rows = res.rows || [];
        } else if (dbDriver === 'mysql' && mysqlPool) {
          const [res] = await mysqlPool.query('SELECT * FROM saved_embeds WHERE guild_id = ? ORDER BY updated_at DESC', [gid]);
          rows = res || [];
        } else {
          rows = (memoryStore.savedEmbeds || []).filter(r => String(r.guild_id || r.guildId) === gid);
        }
      } catch (err) {
        logger.error(`savedEmbeds.list failed (${err.message})`, err, 'DATABASE');
        if (dbDriver !== 'local') throw err;
        rows = (memoryStore.savedEmbeds || []).filter(r => String(r.guild_id || r.guildId) === gid);
      }
      return rows.map(r => this._normalize(r)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    async get(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const sid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        return this._normalize(sqliteDb.prepare('SELECT * FROM saved_embeds WHERE id = ?').get(sid));
      } else if (dbDriver === 'postgres' && pgPool) {
        const res = await pgPool.query('SELECT * FROM saved_embeds WHERE id = $1', [sid]);
        return this._normalize(res.rows[0] || null);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [res] = await mysqlPool.query('SELECT * FROM saved_embeds WHERE id = ?', [sid]);
        return this._normalize((res && res[0]) || null);
      }
      return this._normalize((memoryStore.savedEmbeds || []).find(r => String(r.id) === sid) || null);
    },

    async create(record) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const now = Date.now();
      const id = record.id || `semb_${now}_${Math.random().toString(36).slice(2, 7)}`;
      const entry = this._normalize({
        ...record,
        id,
        embed_json: record.embed || record.embed_json || {},
        createdAt: record.createdAt || now,
        updatedAt: now
      });
      const jsonStr = JSON.stringify(entry.embed);

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO saved_embeds (id, guild_id, name, embed_json, last_channel_id, last_message_id, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(entry.id, entry.guildId, entry.name, jsonStr, entry.lastChannelId, entry.lastMessageId, entry.createdBy, entry.createdAt, entry.updatedAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO saved_embeds (id, guild_id, name, embed_json, last_channel_id, last_message_id, created_by, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `, [entry.id, entry.guildId, entry.name, entry.embed, entry.lastChannelId, entry.lastMessageId, entry.createdBy, entry.createdAt, entry.updatedAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO saved_embeds (id, guild_id, name, embed_json, last_channel_id, last_message_id, created_by, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)
        `, [entry.id, entry.guildId, entry.name, jsonStr, entry.lastChannelId, entry.lastMessageId, entry.createdBy, entry.createdAt, entry.updatedAt]);
      } else {
        if (!memoryStore.savedEmbeds) memoryStore.savedEmbeds = [];
        memoryStore.savedEmbeds = [entry, ...memoryStore.savedEmbeds.filter(r => String(r.id) !== entry.id)];
        saveLocalStore();
      }
      return entry;
    },

    async update(id, partial) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const current = await this.get(id);
      if (!current) return null;
      const merged = this._normalize({
        ...current,
        ...partial,
        id: current.id,
        guildId: current.guildId,
        embed_json: partial.embed !== undefined ? partial.embed : (partial.embed_json !== undefined ? partial.embed_json : current.embed),
        updatedAt: Date.now()
      });
      const jsonStr = JSON.stringify(merged.embed);

      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          UPDATE saved_embeds SET name = ?, embed_json = ?, last_channel_id = ?, last_message_id = ?, updated_at = ?
          WHERE id = ?
        `).run(merged.name, jsonStr, merged.lastChannelId, merged.lastMessageId, merged.updatedAt, merged.id);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          UPDATE saved_embeds SET name = $1, embed_json = $2, last_channel_id = $3, last_message_id = $4, updated_at = $5
          WHERE id = $6
        `, [merged.name, merged.embed, merged.lastChannelId, merged.lastMessageId, merged.updatedAt, merged.id]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          UPDATE saved_embeds SET name = ?, embed_json = ?, last_channel_id = ?, last_message_id = ?, updated_at = ?
          WHERE id = ?
        `, [merged.name, jsonStr, merged.lastChannelId, merged.lastMessageId, merged.updatedAt, merged.id]);
      } else {
        if (!memoryStore.savedEmbeds) memoryStore.savedEmbeds = [];
        const idx = memoryStore.savedEmbeds.findIndex(r => String(r.id) === merged.id);
        if (idx >= 0) memoryStore.savedEmbeds[idx] = merged;
        else memoryStore.savedEmbeds.unshift(merged);
        saveLocalStore();
      }
      return merged;
    },

    async delete(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const sid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM saved_embeds WHERE id = ?').run(sid);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM saved_embeds WHERE id = $1', [sid]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM saved_embeds WHERE id = ?', [sid]);
      } else if (memoryStore.savedEmbeds) {
        memoryStore.savedEmbeds = memoryStore.savedEmbeds.filter(r => String(r.id) !== sid);
        saveLocalStore();
      }
      return true;
    }
  },

  quarantine: {
    _normalize(row) {
      if (!row) return null;
      let savedRoles = [];
      const raw = row.saved_roles_json ?? row.savedRoles ?? [];
      if (Array.isArray(raw)) savedRoles = raw;
      else if (typeof raw === 'string') { try { savedRoles = JSON.parse(raw); } catch { savedRoles = []; } }
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        userId: String(row.user_id ?? row.userId ?? ''),
        savedRoles: Array.isArray(savedRoles) ? savedRoles.map(String) : [],
        reason: String(row.reason || ''),
        moderatorId: String(row.moderator_id ?? row.moderatorId ?? ''),
        source: String(row.source || 'manual'),
        status: String(row.status || 'quarantined'),
        quarantinedAt: Number(row.quarantined_at ?? row.quarantinedAt ?? 0),
        restoredAt: Number(row.restored_at ?? row.restoredAt ?? 0)
      };
    },

    async list(guildId, status = null) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      if (dbDriver === 'sqlite' && sqliteDb) {
        const rows = status
          ? sqliteDb.prepare('SELECT * FROM quarantined_members WHERE guild_id = ? AND status = ? ORDER BY quarantined_at DESC').all(gid, String(status))
          : sqliteDb.prepare('SELECT * FROM quarantined_members WHERE guild_id = ? ORDER BY quarantined_at DESC LIMIT 200').all(gid);
        return rows.map(r => this._normalize(r));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = status
          ? await pgPool.query('SELECT * FROM quarantined_members WHERE guild_id = $1 AND status = $2 ORDER BY quarantined_at DESC', [gid, String(status)])
          : await pgPool.query('SELECT * FROM quarantined_members WHERE guild_id = $1 ORDER BY quarantined_at DESC LIMIT 200', [gid]);
        return rows.map(r => this._normalize(r));
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = status
          ? await mysqlPool.query('SELECT * FROM quarantined_members WHERE guild_id = ? AND status = ? ORDER BY quarantined_at DESC', [gid, String(status)])
          : await mysqlPool.query('SELECT * FROM quarantined_members WHERE guild_id = ? ORDER BY quarantined_at DESC LIMIT 200', [gid]);
        return rows.map(r => this._normalize(r));
      }
      const list = Array.isArray(memoryStore.quarantinedMembers) ? memoryStore.quarantinedMembers : [];
      return list
        .filter(r => String(r.guildId) === gid && (!status || r.status === status))
        .sort((a, b) => (b.quarantinedAt || 0) - (a.quarantinedAt || 0))
        .map(r => this._normalize(r));
    },

    async getActive(guildId, userId) {
      const list = await this.list(guildId, 'quarantined');
      return list.find(r => String(r.userId) === String(userId)) || null;
    },

    async get(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const qid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        return this._normalize(sqliteDb.prepare('SELECT * FROM quarantined_members WHERE id = ?').get(qid));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM quarantined_members WHERE id = $1', [qid]);
        return this._normalize(rows[0]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM quarantined_members WHERE id = ?', [qid]);
        return this._normalize(rows[0]);
      }
      const list = Array.isArray(memoryStore.quarantinedMembers) ? memoryStore.quarantinedMembers : [];
      return this._normalize(list.find(r => String(r.id) === qid));
    },

    async create({ guildId, userId, savedRoles = [], reason = '', moderatorId = '', source = 'manual' }) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const rec = {
        id: `quar_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        guildId: String(guildId),
        userId: String(userId),
        savedRoles: Array.isArray(savedRoles) ? savedRoles.map(String) : [],
        reason: String(reason || '').slice(0, 500),
        moderatorId: String(moderatorId || ''),
        source: String(source || 'manual'),
        status: 'quarantined',
        quarantinedAt: Date.now(),
        restoredAt: 0
      };
      const jsonStr = JSON.stringify(rec.savedRoles);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO quarantined_members (id, guild_id, user_id, saved_roles_json, reason, moderator_id, source, status, quarantined_at, restored_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(rec.id, rec.guildId, rec.userId, jsonStr, rec.reason, rec.moderatorId, rec.source, rec.status, rec.quarantinedAt, rec.restoredAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO quarantined_members (id, guild_id, user_id, saved_roles_json, reason, moderator_id, source, status, quarantined_at, restored_at)
          VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)
        `, [rec.id, rec.guildId, rec.userId, jsonStr, rec.reason, rec.moderatorId, rec.source, rec.status, rec.quarantinedAt, rec.restoredAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO quarantined_members (id, guild_id, user_id, saved_roles_json, reason, moderator_id, source, status, quarantined_at, restored_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [rec.id, rec.guildId, rec.userId, jsonStr, rec.reason, rec.moderatorId, rec.source, rec.status, rec.quarantinedAt, rec.restoredAt]);
      } else {
        if (!memoryStore.quarantinedMembers) memoryStore.quarantinedMembers = [];
        memoryStore.quarantinedMembers.unshift(rec);
        saveLocalStore();
      }
      return rec;
    },

    async markRestored(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const qid = String(id);
      const now = Date.now();
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare("UPDATE quarantined_members SET status = 'restored', restored_at = ? WHERE id = ?").run(now, qid);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query("UPDATE quarantined_members SET status = 'restored', restored_at = $1 WHERE id = $2", [now, qid]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query("UPDATE quarantined_members SET status = 'restored', restored_at = ? WHERE id = ?", [now, qid]);
      } else if (memoryStore.quarantinedMembers) {
        const hit = memoryStore.quarantinedMembers.find(r => String(r.id) === qid);
        if (hit) { hit.status = 'restored'; hit.restoredAt = now; saveLocalStore(); }
      }
      return this.get(qid);
    }
  },

  snapshots: {
    _normalize(row) {
      if (!row) return null;
      const parseArr = (v) => {
        if (Array.isArray(v)) return v;
        if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } }
        return [];
      };
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        name: String(row.name || 'Snapshot'),
        roles: parseArr(row.roles_json ?? row.roles),
        channels: parseArr(row.channels_json ?? row.channels),
        createdBy: String(row.created_by ?? row.createdBy ?? ''),
        createdAt: Number(row.created_at ?? row.createdAt ?? 0)
      };
    },

    async list(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      if (dbDriver === 'sqlite' && sqliteDb) {
        return sqliteDb.prepare('SELECT * FROM server_snapshots WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50').all(gid).map(r => this._normalize(r));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM server_snapshots WHERE guild_id = $1 ORDER BY created_at DESC LIMIT 50', [gid]);
        return rows.map(r => this._normalize(r));
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM server_snapshots WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50', [gid]);
        return rows.map(r => this._normalize(r));
      }
      const list = Array.isArray(memoryStore.serverSnapshots) ? memoryStore.serverSnapshots : [];
      return list.filter(r => String(r.guildId) === gid).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map(r => this._normalize(r));
    },

    async get(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const sid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        return this._normalize(sqliteDb.prepare('SELECT * FROM server_snapshots WHERE id = ?').get(sid));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM server_snapshots WHERE id = $1', [sid]);
        return this._normalize(rows[0]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM server_snapshots WHERE id = ?', [sid]);
        return this._normalize(rows[0]);
      }
      const list = Array.isArray(memoryStore.serverSnapshots) ? memoryStore.serverSnapshots : [];
      return this._normalize(list.find(r => String(r.id) === sid));
    },

    async create({ guildId, name, roles = [], channels = [], createdBy = '' }) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const rec = {
        id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        guildId: String(guildId),
        name: String(name || `Backup ${new Date().toISOString().slice(0, 10)}`).slice(0, 160),
        roles: Array.isArray(roles) ? roles : [],
        channels: Array.isArray(channels) ? channels : [],
        createdBy: String(createdBy || ''),
        createdAt: Date.now()
      };
      const rolesStr = JSON.stringify(rec.roles);
      const chansStr = JSON.stringify(rec.channels);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO server_snapshots (id, guild_id, name, roles_json, channels_json, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(rec.id, rec.guildId, rec.name, rolesStr, chansStr, rec.createdBy, rec.createdAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO server_snapshots (id, guild_id, name, roles_json, channels_json, created_by, created_at)
          VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
        `, [rec.id, rec.guildId, rec.name, rolesStr, chansStr, rec.createdBy, rec.createdAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO server_snapshots (id, guild_id, name, roles_json, channels_json, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [rec.id, rec.guildId, rec.name, rolesStr, chansStr, rec.createdBy, rec.createdAt]);
      } else {
        if (!memoryStore.serverSnapshots) memoryStore.serverSnapshots = [];
        memoryStore.serverSnapshots.unshift(rec);
        saveLocalStore();
      }
      return rec;
    },

    async delete(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const sid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM server_snapshots WHERE id = ?').run(sid);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM server_snapshots WHERE id = $1', [sid]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM server_snapshots WHERE id = ?', [sid]);
      } else if (memoryStore.serverSnapshots) {
        memoryStore.serverSnapshots = memoryStore.serverSnapshots.filter(r => String(r.id) !== sid);
        saveLocalStore();
      }
      return true;
    }
  },

  securityEvents: {
    _normalize(row) {
      if (!row) return null;
      let details = {};
      const raw = row.details_json ?? row.details ?? {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) details = raw;
      else if (typeof raw === 'string') { try { details = JSON.parse(raw); } catch { details = {}; } }
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        eventType: String(row.event_type ?? row.eventType ?? ''),
        actorId: String(row.actor_id ?? row.actorId ?? ''),
        actionTaken: String(row.action_taken ?? row.actionTaken ?? ''),
        details,
        createdAt: Number(row.created_at ?? row.createdAt ?? 0)
      };
    },

    async list(guildId, limit = 50) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      const lim = Math.min(200, Math.max(1, Number(limit) || 50));
      if (dbDriver === 'sqlite' && sqliteDb) {
        return sqliteDb.prepare('SELECT * FROM security_events WHERE guild_id = ? ORDER BY created_at DESC LIMIT ?').all(gid, lim).map(r => this._normalize(r));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM security_events WHERE guild_id = $1 ORDER BY created_at DESC LIMIT $2', [gid, lim]);
        return rows.map(r => this._normalize(r));
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM security_events WHERE guild_id = ? ORDER BY created_at DESC LIMIT ?', [gid, lim]);
        return rows.map(r => this._normalize(r));
      }
      const list = Array.isArray(memoryStore.securityEvents) ? memoryStore.securityEvents : [];
      return list.filter(r => String(r.guildId) === gid).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, lim).map(r => this._normalize(r));
    },

    async log({ guildId, eventType, actorId = '', actionTaken = '', details = {} }) {
      if (dbDriver === 'unavailable') return null;
      const rec = {
        id: `sec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        guildId: String(guildId),
        eventType: String(eventType || 'SECURITY_EVENT'),
        actorId: String(actorId || ''),
        actionTaken: String(actionTaken || ''),
        details: details && typeof details === 'object' ? details : {},
        createdAt: Date.now()
      };
      const jsonStr = JSON.stringify(rec.details);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO security_events (id, guild_id, event_type, actor_id, action_taken, details_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(rec.id, rec.guildId, rec.eventType, rec.actorId, rec.actionTaken, jsonStr, rec.createdAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO security_events (id, guild_id, event_type, actor_id, action_taken, details_json, created_at)
          VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
        `, [rec.id, rec.guildId, rec.eventType, rec.actorId, rec.actionTaken, jsonStr, rec.createdAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO security_events (id, guild_id, event_type, actor_id, action_taken, details_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [rec.id, rec.guildId, rec.eventType, rec.actorId, rec.actionTaken, jsonStr, rec.createdAt]);
      } else {
        if (!memoryStore.securityEvents) memoryStore.securityEvents = [];
        memoryStore.securityEvents.unshift(rec);
        if (memoryStore.securityEvents.length > 500) memoryStore.securityEvents.length = 500;
        saveLocalStore();
      }
      return rec;
    }
  },

  rules: {
    DEFAULT_RULES: [
      { title: 'Be Respectful', description: 'Treat everyone with kindness and respect. Harassment, hate speech, discrimination, or personal attacks are not tolerated.' },
      { title: 'No Spam or Flooding', description: 'Avoid spamming messages, emojis, reactions, links, or mass mentions across text or voice channels.' },
      { title: 'No Self-Promotion', description: 'Do not advertise servers, social links, or services without explicit staff approval or outside designated channels.' },
      { title: 'Keep Channels On-Topic', description: 'Post content in the appropriate channel and follow any pinned channel-specific guidelines.' },
      { title: 'No NSFW or Illegal Content', description: 'Keep the server safe for everyone. Explicit, graphic, pirated, or illegal material is strictly prohibited.' },
      { title: 'Protect Privacy', description: 'Never share personal or private information belonging to yourself or others (doxxing results in an immediate ban).' },
      { title: 'Follow Discord ToS & Guidelines', description: 'All members must comply with Discord Terms of Service and Community Guidelines at all times.' },
      { title: 'Respect Staff Decisions', description: 'Follow moderator instructions calmly. If you disagree with a decision, open a ticket or appeal respectfully.' }
    ],

    _defaultConfig(guildId) {
      return {
        guildId: String(guildId),
        title: '{server} — Server Rules',
        description: 'Please read and follow all rules below to keep our community welcoming and safe.',
        color: '#6366F1',
        bannerUrl: '',
        thumbnailUrl: '',
        footerText: '{server}',
        footerIconUrl: '',
        showTimestamp: true,
        layoutMode: 'fields',
        channelId: '',
        messageId: '',
        updatedAt: Date.now()
      };
    },

    _normConfig(row, guildId) {
      if (!row) return this._defaultConfig(guildId);
      return {
        guildId: String(row.guild_id ?? row.guildId ?? guildId),
        title: String(row.title || '{server} — Server Rules'),
        description: String(row.description ?? 'Please read and follow all rules below to keep our community welcoming and safe.'),
        color: String(row.color || '#6366F1'),
        bannerUrl: String(row.banner_url ?? row.bannerUrl ?? ''),
        thumbnailUrl: String(row.thumbnail_url ?? row.thumbnailUrl ?? ''),
        footerText: row.footer_text !== undefined ? String(row.footer_text) : (row.footerText !== undefined ? String(row.footerText) : '{server}'),
        footerIconUrl: String(row.footer_icon_url ?? row.footerIconUrl ?? ''),
        showTimestamp: row.show_timestamp !== undefined ? Boolean(row.show_timestamp) : (row.showTimestamp !== undefined ? Boolean(row.showTimestamp) : true),
        layoutMode: (row.layout_mode ?? row.layoutMode) === 'description' ? 'description' : 'fields',
        channelId: String(row.channel_id ?? row.channelId ?? ''),
        messageId: String(row.message_id ?? row.messageId ?? ''),
        updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0)
      };
    },

    _normItem(row) {
      if (!row) return null;
      return {
        id: String(row.id),
        guildId: String(row.guild_id ?? row.guildId ?? ''),
        position: Number(row.position || 0),
        title: String(row.title || ''),
        description: String(row.description || ''),
        enabled: row.enabled !== undefined ? Boolean(row.enabled) : true,
        createdAt: Number(row.created_at ?? row.createdAt ?? 0),
        updatedAt: Number(row.updated_at ?? row.updatedAt ?? 0)
      };
    },

    async getConfig(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      let row = null;
      if (dbDriver === 'sqlite' && sqliteDb) {
        row = sqliteDb.prepare('SELECT * FROM guild_rules_config WHERE guild_id = ?').get(gid);
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM guild_rules_config WHERE guild_id = $1', [gid]);
        row = rows[0];
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM guild_rules_config WHERE guild_id = ?', [gid]);
        row = rows[0];
      } else if (memoryStore.guildRulesConfig) {
        row = memoryStore.guildRulesConfig[gid];
      }
      if (!row) {
        const def = this._defaultConfig(gid);
        await this.saveConfig(gid, def);
        return def;
      }
      return this._normConfig(row, gid);
    },

    async saveConfig(guildId, patch = {}) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      let existing = null;
      if (dbDriver === 'sqlite' && sqliteDb) {
        existing = sqliteDb.prepare('SELECT * FROM guild_rules_config WHERE guild_id = ?').get(gid);
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM guild_rules_config WHERE guild_id = $1', [gid]);
        existing = rows[0];
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM guild_rules_config WHERE guild_id = ?', [gid]);
        existing = rows[0];
      } else if (memoryStore.guildRulesConfig) {
        existing = memoryStore.guildRulesConfig[gid];
      }
      const base = this._normConfig(existing, gid);
      const next = {
        guildId: gid,
        title: patch.title !== undefined ? String(patch.title || '{server} — Server Rules').slice(0, 256) : base.title,
        description: patch.description !== undefined ? String(patch.description || '').slice(0, 2000) : base.description,
        color: /^#[0-9A-Fa-f]{6}$/.test(String(patch.color || base.color)) ? String(patch.color || base.color).toUpperCase() : base.color,
        bannerUrl: patch.bannerUrl !== undefined ? String(patch.bannerUrl || '').trim() : base.bannerUrl,
        thumbnailUrl: patch.thumbnailUrl !== undefined ? String(patch.thumbnailUrl || '').trim() : base.thumbnailUrl,
        footerText: patch.footerText !== undefined ? String(patch.footerText || '').slice(0, 256) : base.footerText,
        footerIconUrl: patch.footerIconUrl !== undefined ? String(patch.footerIconUrl || '').trim() : base.footerIconUrl,
        showTimestamp: patch.showTimestamp !== undefined ? Boolean(patch.showTimestamp) : base.showTimestamp,
        layoutMode: (patch.layoutMode === 'description' || (patch.layoutMode === undefined && base.layoutMode === 'description')) ? 'description' : 'fields',
        channelId: patch.channelId !== undefined ? String(patch.channelId || '').trim() : base.channelId,
        messageId: patch.messageId !== undefined ? String(patch.messageId || '').trim() : base.messageId,
        updatedAt: Date.now()
      };
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO guild_rules_config (guild_id, title, description, color, banner_url, thumbnail_url, footer_text, footer_icon_url, show_timestamp, layout_mode, channel_id, message_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(guild_id) DO UPDATE SET
            title=excluded.title, description=excluded.description, color=excluded.color,
            banner_url=excluded.banner_url, thumbnail_url=excluded.thumbnail_url,
            footer_text=excluded.footer_text, footer_icon_url=excluded.footer_icon_url,
            show_timestamp=excluded.show_timestamp, layout_mode=excluded.layout_mode,
            channel_id=excluded.channel_id, message_id=excluded.message_id, updated_at=excluded.updated_at
        `).run(next.guildId, next.title, next.description, next.color, next.bannerUrl, next.thumbnailUrl, next.footerText, next.footerIconUrl, next.showTimestamp ? 1 : 0, next.layoutMode, next.channelId, next.messageId, next.updatedAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO guild_rules_config (guild_id, title, description, color, banner_url, thumbnail_url, footer_text, footer_icon_url, show_timestamp, layout_mode, channel_id, message_id, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT (guild_id) DO UPDATE SET
            title=EXCLUDED.title, description=EXCLUDED.description, color=EXCLUDED.color,
            banner_url=EXCLUDED.banner_url, thumbnail_url=EXCLUDED.thumbnail_url,
            footer_text=EXCLUDED.footer_text, footer_icon_url=EXCLUDED.footer_icon_url,
            show_timestamp=EXCLUDED.show_timestamp, layout_mode=EXCLUDED.layout_mode,
            channel_id=EXCLUDED.channel_id, message_id=EXCLUDED.message_id, updated_at=EXCLUDED.updated_at
        `, [next.guildId, next.title, next.description, next.color, next.bannerUrl, next.thumbnailUrl, next.footerText, next.footerIconUrl, next.showTimestamp, next.layoutMode, next.channelId, next.messageId, next.updatedAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO guild_rules_config (guild_id, title, description, color, banner_url, thumbnail_url, footer_text, footer_icon_url, show_timestamp, layout_mode, channel_id, message_id, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON DUPLICATE KEY UPDATE
            title=VALUES(title), description=VALUES(description), color=VALUES(color),
            banner_url=VALUES(banner_url), thumbnail_url=VALUES(thumbnail_url),
            footer_text=VALUES(footer_text), footer_icon_url=VALUES(footer_icon_url),
            show_timestamp=VALUES(show_timestamp), layout_mode=VALUES(layout_mode),
            channel_id=VALUES(channel_id), message_id=VALUES(message_id), updated_at=VALUES(updated_at)
        `, [next.guildId, next.title, next.description, next.color, next.bannerUrl, next.thumbnailUrl, next.footerText, next.footerIconUrl, next.showTimestamp ? 1 : 0, next.layoutMode, next.channelId, next.messageId, next.updatedAt]);
      } else {
        if (!memoryStore.guildRulesConfig) memoryStore.guildRulesConfig = {};
        memoryStore.guildRulesConfig[gid] = next;
        saveLocalStore();
      }
      return next;
    },

    async listItems(guildId, autoSeed = true) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      let rows = [];
      if (dbDriver === 'sqlite' && sqliteDb) {
        rows = sqliteDb.prepare('SELECT * FROM guild_rules_items WHERE guild_id = ? ORDER BY position ASC, created_at ASC').all(gid);
      } else if (dbDriver === 'postgres' && pgPool) {
        const res = await pgPool.query('SELECT * FROM guild_rules_items WHERE guild_id = $1 ORDER BY position ASC, created_at ASC', [gid]);
        rows = res.rows;
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [res] = await mysqlPool.query('SELECT * FROM guild_rules_items WHERE guild_id = ? ORDER BY position ASC, created_at ASC', [gid]);
        rows = res;
      } else {
        rows = (Array.isArray(memoryStore.guildRulesItems) ? memoryStore.guildRulesItems : [])
          .filter(r => String(r.guildId) === gid)
          .sort((a, b) => (a.position || 0) - (b.position || 0));
      }
      if (rows.length === 0 && autoSeed) {
        return this.seedDefaults(gid);
      }
      return rows.map(r => this._normItem(r));
    },

    async getItem(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const rid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        return this._normItem(sqliteDb.prepare('SELECT * FROM guild_rules_items WHERE id = ?').get(rid));
      } else if (dbDriver === 'postgres' && pgPool) {
        const { rows } = await pgPool.query('SELECT * FROM guild_rules_items WHERE id = $1', [rid]);
        return this._normItem(rows[0]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        const [rows] = await mysqlPool.query('SELECT * FROM guild_rules_items WHERE id = ?', [rid]);
        return this._normItem(rows[0]);
      }
      return this._normItem((memoryStore.guildRulesItems || []).find(r => String(r.id) === rid));
    },

    async createItem({ guildId, title, description = '', enabled = true, position = null }) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      const existing = await this.listItems(gid, false);
      const now = Date.now();
      const rec = {
        id: `rule_${now}_${Math.random().toString(36).slice(2, 7)}`,
        guildId: gid,
        position: position !== null && Number.isFinite(Number(position)) ? Number(position) : existing.length,
        title: String(title || 'Rule').trim().slice(0, 256),
        description: String(description || '').trim().slice(0, 1024),
        enabled: enabled !== false,
        createdAt: now,
        updatedAt: now
      };
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare(`
          INSERT INTO guild_rules_items (id, guild_id, position, title, description, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(rec.id, rec.guildId, rec.position, rec.title, rec.description, rec.enabled ? 1 : 0, rec.createdAt, rec.updatedAt);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query(`
          INSERT INTO guild_rules_items (id, guild_id, position, title, description, enabled, created_at, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [rec.id, rec.guildId, rec.position, rec.title, rec.description, rec.enabled, rec.createdAt, rec.updatedAt]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query(`
          INSERT INTO guild_rules_items (id, guild_id, position, title, description, enabled, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?)
        `, [rec.id, rec.guildId, rec.position, rec.title, rec.description, rec.enabled ? 1 : 0, rec.createdAt, rec.updatedAt]);
      } else {
        if (!memoryStore.guildRulesItems) memoryStore.guildRulesItems = [];
        memoryStore.guildRulesItems.push(rec);
        saveLocalStore();
      }
      return rec;
    },

    async updateItem(id, patch = {}) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const existing = await this.getItem(id);
      if (!existing) return null;
      const next = {
        ...existing,
        position: patch.position !== undefined ? Number(patch.position) : existing.position,
        title: patch.title !== undefined ? String(patch.title || existing.title).trim().slice(0, 256) : existing.title,
        description: patch.description !== undefined ? String(patch.description || '').trim().slice(0, 1024) : existing.description,
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
        updatedAt: Date.now()
      };
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('UPDATE guild_rules_items SET position=?, title=?, description=?, enabled=?, updated_at=? WHERE id=?')
          .run(next.position, next.title, next.description, next.enabled ? 1 : 0, next.updatedAt, next.id);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('UPDATE guild_rules_items SET position=$1, title=$2, description=$3, enabled=$4, updated_at=$5 WHERE id=$6',
          [next.position, next.title, next.description, next.enabled, next.updatedAt, next.id]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('UPDATE guild_rules_items SET position=?, title=?, description=?, enabled=?, updated_at=? WHERE id=?',
          [next.position, next.title, next.description, next.enabled ? 1 : 0, next.updatedAt, next.id]);
      } else if (memoryStore.guildRulesItems) {
        const idx = memoryStore.guildRulesItems.findIndex(r => String(r.id) === next.id);
        if (idx >= 0) memoryStore.guildRulesItems[idx] = next;
        saveLocalStore();
      }
      return next;
    },

    async deleteItem(id) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const rid = String(id);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM guild_rules_items WHERE id = ?').run(rid);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM guild_rules_items WHERE id = $1', [rid]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM guild_rules_items WHERE id = ?', [rid]);
      } else if (memoryStore.guildRulesItems) {
        memoryStore.guildRulesItems = memoryStore.guildRulesItems.filter(r => String(r.id) !== rid);
        saveLocalStore();
      }
      return true;
    },

    async reorderItems(guildId, orderedIds = []) {
      const gid = String(guildId);
      const updated = [];
      for (let i = 0; i < orderedIds.length; i++) {
        const item = await this.getItem(orderedIds[i]);
        if (item && String(item.guildId) === gid) {
          updated.push(await this.updateItem(item.id, { position: i }));
        }
      }
      return updated;
    },

    async seedDefaults(guildId) {
      const gid = String(guildId);
      const created = [];
      for (let i = 0; i < this.DEFAULT_RULES.length; i++) {
        const d = this.DEFAULT_RULES[i];
        created.push(await this.createItem({ guildId: gid, title: d.title, description: d.description, enabled: true, position: i }));
      }
      return created;
    },

    async resetToDefaults(guildId) {
      if (dbDriver === 'unavailable') throw createDbUnavailableError(dbUnavailableReason);
      const gid = String(guildId);
      if (dbDriver === 'sqlite' && sqliteDb) {
        sqliteDb.prepare('DELETE FROM guild_rules_items WHERE guild_id = ?').run(gid);
      } else if (dbDriver === 'postgres' && pgPool) {
        await pgPool.query('DELETE FROM guild_rules_items WHERE guild_id = $1', [gid]);
      } else if (dbDriver === 'mysql' && mysqlPool) {
        await mysqlPool.query('DELETE FROM guild_rules_items WHERE guild_id = ?', [gid]);
      } else if (memoryStore.guildRulesItems) {
        memoryStore.guildRulesItems = memoryStore.guildRulesItems.filter(r => String(r.guildId) !== gid);
        saveLocalStore();
      }
      return this.seedDefaults(gid);
    }
  }
};

module.exports = db;
