/**
 * Per-Bot Discord Presence & Activity Manager (discord.js v14)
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
 * Build an isolated Discord v14 presence payload strictly for one bot config & client.
 */
function buildBotPresencePayload(botConfig = {}, client = null) {
  const rawStatus = String(botConfig.presence_status ?? botConfig.presenceStatus ?? botConfig.status ?? 'online').trim().toLowerCase();
  const status = STATUS_MAP[rawStatus] || STATUS_MAP.online;

  const rawType = String(botConfig.activity_type ?? botConfig.activityType ?? 'custom').trim().toLowerCase();
  const typeEnum = getActivityTypeEnum(rawType);

  const rawText = botConfig.activity_text !== undefined ? botConfig.activity_text : (botConfig.activityText ?? '');
  const parsedText = interpolateVariables(String(rawText || '').trim(), client).trim();
  const streamUrl = String(botConfig.activity_url ?? botConfig.activityUrl ?? '').trim();

  // When activity_type is 'none' or activity_text is blank, keep activities empty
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
 * Apply presence strictly to one specific bot client instance.
 */
function applyBotPresence(botId, client, botConfig = {}) {
  if (!client || !client.user || typeof client.user.setPresence !== 'function') {
    return null;
  }
  try {
    const payload = buildBotPresencePayload(botConfig, client);
    client.user.setPresence(payload);
    return payload;
  } catch (err) {
    logger.warn(`Failed setting presence for bot [${botId}]: ${err.message}`, 'PRESENCE');
    return null;
  }
}

module.exports = {
  applyBotPresence,
  buildBotPresencePayload,
  getActivityTypeEnum,
  interpolateVariables
};
