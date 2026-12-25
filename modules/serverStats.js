/**
 * Live Server Stats Engine (/modules/serverStats.js)
 * Auto-updating voice channel counters (Total Members, Humans, Bots, Boosts, Channels, Roles)
 * Uses a safe 10-minute sync interval with strict dirty-checking and a per-channel
 * 2-renames-per-10-minutes rate-limit tracker.
 */

const { ChannelType, PermissionsBitField } = require('discord.js');
const { db } = require('../shared');
const logger = require('../shared/utils/logger');

const STAT_TYPES = {
  total_members: { label: 'Total Members', defaultTemplate: 'Members: {count}' },
  humans: { label: 'Humans', defaultTemplate: 'Humans: {count}' },
  bots: { label: 'Bots', defaultTemplate: 'Bots: {count}' },
  boosts: { label: 'Boosts', defaultTemplate: 'Boosts: {count}' },
  channels: { label: 'Channels', defaultTemplate: 'Channels: {count}' },
  roles: { label: 'Roles', defaultTemplate: 'Roles: {count}' }
};

// Track recent channel rename timestamps to respect Discord's 2 renames / 10 min limit
const renameHistory = new Map(); // channelId -> number[]
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_RENAMES_PER_WINDOW = 2;

let syncIntervalHandle = null;

function canRenameChannel(channelId) {
  const now = Date.now();
  const prev = (renameHistory.get(String(channelId)) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
  renameHistory.set(String(channelId), prev);
  return prev.length < MAX_RENAMES_PER_WINDOW;
}

function recordChannelRename(channelId) {
  const now = Date.now();
  const prev = (renameHistory.get(String(channelId)) || []).filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
  prev.push(now);
  renameHistory.set(String(channelId), prev);
}

async function computeGuildMetrics(guild) {
  // Ensure fresh member count without hitting heavy fetch limits unnecessarily
  const totalMembers = Number(guild.memberCount || guild.members.cache.size || 0);
  let humans = 0;
  let bots = 0;

  if (guild.members.cache.size > 0) {
    for (const m of guild.members.cache.values()) {
      if (m.user?.bot) bots++;
      else humans++;
    }
    // If cache is partial, estimate humans cleanly from totalMembers - bots
    if (guild.members.cache.size < totalMembers) {
      humans = Math.max(0, totalMembers - bots);
    }
  } else {
    humans = totalMembers;
  }

  return {
    total_members: totalMembers,
    humans,
    bots,
    boosts: Number(guild.premiumSubscriptionCount || 0),
    channels: Number(guild.channels.cache.size || 0),
    roles: Number(Math.max(0, guild.roles.cache.size - 1)) // exclude @everyone
  };
}

function formatCounterName(template, value) {
  const safeTpl = String(template || 'Count: {count}').trim() || 'Count: {count}';
  const formatted = safeTpl.replace(/\{count\}/gi, Number(value || 0).toLocaleString());
  return formatted.slice(0, 100);
}

function normalizeCounters(settings) {
  const sc = settings?.statChannels || {};
  if (Array.isArray(sc.counters) && sc.counters.length > 0) {
    return sc.counters;
  }
  // Migrate legacy single memberCountChannelId seamlessly
  const legacy = [];
  if (sc.memberCountChannelId) {
    legacy.push({
      id: 'stat_legacy_members',
      type: 'total_members',
      channelId: String(sc.memberCountChannelId),
      template: 'Members: {count}',
      enabled: Boolean(sc.enabled),
      lastName: '',
      lastSyncedAt: 0,
      lastRenamedAt: 0
    });
  }
  return legacy;
}

async function createLockedStatVoiceChannel(guild, name) {
  return guild.channels.create({
    name: String(name).slice(0, 100),
    type: ChannelType.GuildVoice,
    permissionOverwrites: [
      {
        id: guild.roles.everyone.id,
        allow: [PermissionsBitField.Flags.ViewChannel],
        deny: [PermissionsBitField.Flags.Connect]
      }
    ],
    reason: 'Live Server Stats counter channel'
  });
}

/**
 * Sync all enabled stat counters for a single guild with strict dirty-checking.
 */
async function syncGuildStats(guild) {
  if (!guild) return { updated: 0, skipped: 0, rateLimited: 0 };

  const settings = await db.guilds.get(guild.id);
  const counters = normalizeCounters(settings);
  if (counters.length === 0) return { updated: 0, skipped: 0, rateLimited: 0 };

  const metrics = await computeGuildMetrics(guild);
  const now = Date.now();
  let updated = 0;
  let skipped = 0;
  let rateLimited = 0;
  let changedDb = false;

  const nextCounters = [];
  for (const c of counters) {
    if (!c || !c.enabled || !c.channelId) {
      nextCounters.push(c);
      skipped++;
      continue;
    }

    const val = metrics[c.type] ?? 0;
    const desiredName = formatCounterName(c.template || STAT_TYPES[c.type]?.defaultTemplate, val);
    let chan = guild.channels.cache.get(String(c.channelId));
    if (!chan) chan = await guild.channels.fetch(String(c.channelId)).catch(() => null);

    if (!chan) {
      nextCounters.push({ ...c, lastSyncedAt: now, lastError: 'Channel not found' });
      changedDb = true;
      skipped++;
      continue;
    }

    // Dirty-checking: ONLY rename when the text actually changed
    if (chan.name === desiredName) {
      nextCounters.push({ ...c, lastName: chan.name, lastSyncedAt: now, lastError: '' });
      changedDb = true;
      skipped++;
      continue;
    }

    // Rate-limit guard: max 2 renames per 10 minutes per channel
    if (!canRenameChannel(chan.id)) {
      nextCounters.push({ ...c, lastName: chan.name, lastSyncedAt: now, lastError: 'Rate-limit cooldown (2/10m)' });
      changedDb = true;
      rateLimited++;
      continue;
    }

    try {
      await chan.setName(desiredName, 'Live Server Stats update');
      recordChannelRename(chan.id);
      updated++;
      changedDb = true;
      nextCounters.push({
        ...c,
        lastName: desiredName,
        lastSyncedAt: now,
        lastRenamedAt: now,
        lastError: ''
      });
    } catch (err) {
      logger.warn(`Failed renaming stat channel ${chan.id} in ${guild.name}: ${err.message}`, 'STATS');
      nextCounters.push({ ...c, lastSyncedAt: now, lastError: err.message });
      changedDb = true;
      skipped++;
    }
  }

  if (changedDb) {
    await db.guilds.update(guild.id, {
      statChannels: {
        ...(settings.statChannels || {}),
        enabled: nextCounters.some(c => c && c.enabled),
        counters: nextCounters
      }
    });
  }

  return { updated, skipped, rateLimited, metrics };
}

async function syncAllGuildStats(client) {
  if (!client || !client.guilds) return;
  for (const guild of client.guilds.cache.values()) {
    await syncGuildStats(guild).catch(err => {
      logger.warn(`Server stats sync warning for ${guild.name}: ${err.message}`, 'STATS');
    });
  }
}

function startServerStatsScheduler(client) {
  if (syncIntervalHandle) return syncIntervalHandle;
  // Safe 10-minute sync interval honoring Discord's 2-renames-per-10-min channel limit
  syncIntervalHandle = setInterval(() => {
    syncAllGuildStats(client).catch(() => {});
  }, RATE_LIMIT_WINDOW_MS);
  if (syncIntervalHandle.unref) syncIntervalHandle.unref();
  return syncIntervalHandle;
}

module.exports = {
  STAT_TYPES,
  computeGuildMetrics,
  formatCounterName,
  normalizeCounters,
  canRenameChannel,
  recordChannelRename,
  createLockedStatVoiceChannel,
  syncGuildStats,
  syncAllGuildStats,
  startServerStatsScheduler
};
