/**
 * Per-Bot Discord Presence & Rotating Activity Manager (discord.js v14)
 * Strictly isolated per botId/client — zero global presence overwrites,
 * zero hardcoded "OmniBots" / "Powered by" / aimsetu default text.
 */

let ActivityType;
let PresenceUpdateStatus;
try {
  const djs = require('discord.js');
  ActivityType = djs.ActivityType;
  PresenceUpdateStatus = djs.PresenceUpdateStatus;
} catch {
  ActivityType = {
    Playing: 0,
    Streaming: 1,
    Listening: 2,
    Watching: 3,
    Custom: 4,
    Competing: 5
  };
  PresenceUpdateStatus = {
    Online: 'online',
    Idle: 'idle',
    DoNotDisturb: 'dnd',
    Invisible: 'invisible'
  };
}
const logger = require('../../shared/utils/logger');

const VALID_STATUSES = ['online', 'idle', 'dnd', 'invisible'];
const VALID_ACTIVITY_TYPES = ['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'];
const MIN_ROTATION_INTERVAL_SEC = 15;
const DEFAULT_ROTATION_INTERVAL_SEC = 30;
const PLACEHOLDER_REFRESH_MS = 5 * 60 * 1000;

const STATUS_MAP = {
  online: PresenceUpdateStatus.Online || 'online',
  idle: PresenceUpdateStatus.Idle || 'idle',
  dnd: PresenceUpdateStatus.DoNotDisturb || 'dnd',
  invisible: PresenceUpdateStatus.Invisible || 'invisible'
};

/**
 * Map activity_type string strictly to Discord.js ActivityType enum (or null for 'none').
 */
function getActivityTypeEnum(typeStr) {
  switch (String(typeStr || '').trim().toLowerCase()) {
    case 'playing':
      return ActivityType.Playing;
    case 'watching':
      return ActivityType.Watching;
    case 'listening':
      return ActivityType.Listening;
    case 'competing':
      return ActivityType.Competing;
    case 'streaming':
      return ActivityType.Streaming;
    case 'custom':
      return ActivityType.Custom;
    case 'none':
      return null;
    default:
      return ActivityType.Custom;
  }
}

/**
 * Normalize a bot's rotating presence_activities array, optionally migrating legacy single fields.
 */
function normalizePresenceActivities(rawActivities, fallbackStatus = 'online', legacyConfig = null) {
  const safeFallback = VALID_STATUSES.includes(String(fallbackStatus || '').trim().toLowerCase())
    ? String(fallbackStatus).trim().toLowerCase()
    : 'online';

  let sourceArr = null;
  if (Array.isArray(rawActivities)) {
    sourceArr = rawActivities;
  } else if (typeof rawActivities === 'string' && rawActivities.trim()) {
    try {
      const parsed = JSON.parse(rawActivities);
      if (Array.isArray(parsed)) sourceArr = parsed;
    } catch {
      sourceArr = null;
    }
  }

  const normalized = [];
  if (Array.isArray(sourceArr)) {
    for (const item of sourceArr) {
      if (!item || typeof item !== 'object') continue;
      const rawType = String(item.type || '').trim().toLowerCase();
      const type = VALID_ACTIVITY_TYPES.includes(rawType) ? rawType : 'custom';
      const text = String(item.text || '').trim().slice(0, 128);
      const rawItemStatus = String(item.status || '').trim().toLowerCase();
      const status = VALID_STATUSES.includes(rawItemStatus) ? rawItemStatus : safeFallback;
      const url = String(item.url || '').trim().slice(0, 512);
      if (type === 'none' || text) {
        normalized.push({ type, text, status, url });
      }
    }
  }

  if (normalized.length === 0 && legacyConfig) {
    const legText = String(legacyConfig.activity_text ?? legacyConfig.activityText ?? '').trim().slice(0, 128);
    const rawLegType = String(legacyConfig.activity_type ?? legacyConfig.activityType ?? 'custom').trim().toLowerCase();
    const legType = VALID_ACTIVITY_TYPES.includes(rawLegType) ? rawLegType : 'custom';
    const legUrl = String(legacyConfig.activity_url ?? legacyConfig.activityUrl ?? '').trim().slice(0, 512);
    if (legText) {
      normalized.push({ type: legType, text: legText, status: safeFallback, url: legUrl });
    }
  }

  return normalized;
}

/**
 * Check whether an activity text contains dynamic guild placeholders.
 */
function hasDynamicPlaceholders(text) {
  return /\{(servers|members|users|commands)\}/i.test(String(text || ''));
}

/**
 * Replace placeholders strictly from THIS specific bot client's guilds cache.
 */
function interpolateVariables(text, client) {
  if (!text) return '';
  const guilds = client?.guilds?.cache;
  const serverCount = guilds ? (guilds.size || 0) : 0;
  let memberCount = 0;
  if (guilds && typeof guilds.reduce === 'function') {
    memberCount = guilds.reduce((acc, g) => acc + (Number(g?.memberCount) || 0), 0);
  } else if (guilds && typeof guilds.values === 'function') {
    for (const g of guilds.values()) memberCount += Number(g?.memberCount) || 0;
  }
  const commandCount = client?.commands ? (client.commands.size || 0) : 0;

  return String(text)
    .replace(/\{servers\}/gi, serverCount.toLocaleString())
    .replace(/\{members\}/gi, memberCount.toLocaleString())
    .replace(/\{users\}/gi, memberCount.toLocaleString())
    .replace(/\{commands\}/gi, commandCount.toLocaleString());
}

/**
 * Build an isolated Discord v14 presence payload from a single rotation entry.
 */
function buildEntryPresencePayload(entry = {}, fallbackStatus = 'online', client = null) {
  const safeFallback = VALID_STATUSES.includes(String(fallbackStatus || '').trim().toLowerCase())
    ? String(fallbackStatus).trim().toLowerCase()
    : 'online';
  const entryStatus = String(entry?.status || '').trim().toLowerCase();
  const status = STATUS_MAP[VALID_STATUSES.includes(entryStatus) ? entryStatus : safeFallback] || STATUS_MAP.online;

  const rawType = String(entry?.type ?? 'custom').trim().toLowerCase();
  const typeEnum = getActivityTypeEnum(rawType);
  const parsedText = interpolateVariables(String(entry?.text ?? '').trim(), client).trim();
  const streamUrl = String(entry?.url ?? '').trim();

  if (typeEnum === null || !parsedText) {
    return { status, activities: [] };
  }

  let activityObj;
  if (typeEnum === ActivityType.Custom) {
    activityObj = {
      name: parsedText.slice(0, 128),
      state: parsedText.slice(0, 128),
      type: ActivityType.Custom
    };
  } else if (typeEnum === ActivityType.Streaming) {
    const validStreamUrl = /^https?:\/\/(www\.)?(twitch\.tv|youtube\.com|youtu\.be)\//i.test(streamUrl) || /^https?:\/\/\S+$/i.test(streamUrl);
    if (validStreamUrl) {
      activityObj = {
        name: parsedText.slice(0, 128),
        type: ActivityType.Streaming,
        url: streamUrl
      };
    } else {
      activityObj = {
        name: parsedText.slice(0, 128),
        type: ActivityType.Streaming
      };
    }
  } else {
    activityObj = {
      name: parsedText.slice(0, 128),
      type: typeEnum
    };
  }

  return {
    status,
    activities: [activityObj]
  };
}

/**
 * Build an isolated Discord v14 presence payload strictly for one bot config & client.
 */
function buildBotPresencePayload(botConfig = {}, client = null, entryIndex = 0) {
  const rawStatus = String(botConfig.presence_status ?? botConfig.presenceStatus ?? botConfig.status ?? 'online').trim().toLowerCase();
  const fallbackStatus = VALID_STATUSES.includes(rawStatus) ? rawStatus : 'online';
  const activities = normalizePresenceActivities(botConfig.presence_activities, fallbackStatus, botConfig);

  if (activities.length === 0) {
    return { status: STATUS_MAP[fallbackStatus] || STATUS_MAP.online, activities: [] };
  }

  const safeIdx = Math.abs(parseInt(entryIndex, 10) || 0) % activities.length;
  return buildEntryPresencePayload(activities[safeIdx], fallbackStatus, client);
}

/**
 * Apply presence strictly to one specific bot client instance.
 */
function applyBotPresence(botId, client, botConfig = {}, entryIndex = 0) {
  if (!client || !client.user || typeof client.user.setPresence !== 'function') {
    return null;
  }
  try {
    const payload = buildBotPresencePayload(botConfig, client, entryIndex);
    client.user.setPresence(payload);
    return payload;
  } catch (err) {
    logger.warn(`Failed setting presence for bot [${botId}]: ${err.message}`, 'PRESENCE');
    return null;
  }
}

module.exports = {
  VALID_STATUSES,
  VALID_ACTIVITY_TYPES,
  MIN_ROTATION_INTERVAL_SEC,
  DEFAULT_ROTATION_INTERVAL_SEC,
  PLACEHOLDER_REFRESH_MS,
  STATUS_MAP,
  applyBotPresence,
  buildBotPresencePayload,
  buildEntryPresencePayload,
  normalizePresenceActivities,
  hasDynamicPlaceholders,
  getActivityTypeEnum,
  interpolateVariables
};
