/**
 * Tiered Security, Anti-Raid, Anti-Nuke, Heat AutoMod, Panic Mode & Snapshots Engine
 * Zero bot branding in all outgoing Discord messages, DMs, and embeds.
 */

const { ChannelType, PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
const {
  getNormalizedSecurity,
  executePunishment
} = require('./punishmentEngine');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

// In-memory sliding windows (fast, zero DB lock overhead)
const joinRateWindows = new Map();     // guildId -> [timestamps]
const antiNukeWindows = new Map();     // `${guildId}:${actorId}:${eventType}` -> [timestamps]
const userHeatState = new Map();       // `${guildId}:${userId}` -> { heat, lastAt, strikes }

const DANGEROUS_PERM_FLAGS = [
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles,
  PermissionsBitField.Flags.ManageChannels,
  PermissionsBitField.Flags.BanMembers,
  PermissionsBitField.Flags.KickMembers,
  PermissionsBitField.Flags.ManageWebhooks,
  PermissionsBitField.Flags.MentionEveryone
];

function isOwnerOrExtraOwner(guild, userId, sec) {
  const uid = String(userId || '');
  if (!uid || !guild) return false;
  if (guild.ownerId && String(guild.ownerId) === uid) return true;
  if (guild.client?.user?.id && String(guild.client.user.id) === uid) return true;
  return Array.isArray(sec?.extraOwners) && sec.extraOwners.includes(uid);
}

function isWhitelisted(guild, memberOrUserId, moduleKey, sec, isPremium = false) {
  const uid = typeof memberOrUserId === 'object' ? String(memberOrUserId?.id || '') : String(memberOrUserId || '');
  if (!uid) return false;
  if (isOwnerOrExtraOwner(guild, uid, sec)) return true;

  const globalUsers = sec?.whitelist?.users || [];
  const globalRoles = sec?.whitelist?.roles || [];
  if (globalUsers.includes(uid)) return true;

  const member = typeof memberOrUserId === 'object' && memberOrUserId?.roles?.cache
    ? memberOrUserId
    : guild?.members?.cache?.get(uid);
  if (member?.roles?.cache) {
    if (globalRoles.some(rid => member.roles.cache.has(rid))) return true;
  }

  // Granular per-module whitelist (Premium)
  if (isPremium && moduleKey && sec?.whitelist?.byModule?.[moduleKey]) {
    const modWl = sec.whitelist.byModule[moduleKey];
    if ((modWl.users || []).includes(uid)) return true;
    if (member?.roles?.cache && (modWl.roles || []).some(rid => member.roles.cache.has(rid))) return true;
  }
  return false;
}

async function sendSecurityAlert({
  guild,
  title,
  description,
  fields = [],
  color = '#EF4444',
  actorId = '',
  eventType = 'SECURITY_ALERT',
  actionTaken = '',
  sec = null,
  dmOwner = false,
  isPremium = false
}) {
  if (!guild) return;
  await db.securityEvents.log({
    guildId: guild.id,
    eventType,
    actorId: String(actorId || ''),
    actionTaken: String(actionTaken || ''),
    details: { title, description }
  }).catch(() => {});

  const embed = createRichEmbed({
    guild,
    title,
    description,
    color,
    fields,
    module: 'Security',
    footer: guild.name || 'Security Alert'
  });

  if (sec?.alertChannelId) {
    const ch = guild.channels.cache.get(sec.alertChannelId) ||
      await guild.channels.fetch(sec.alertChannelId).catch(() => null);
    if (ch && ch.isTextBased()) {
      await ch.send({ embeds: [embed] }).catch(() => {});
    }
  }

  if (dmOwner && sec?.ownerDmAlerts) {
    const recipientIds = new Set();
    if (guild.ownerId) recipientIds.add(String(guild.ownerId));
    if (isPremium && Array.isArray(sec.extraOwners)) {
      for (const eo of sec.extraOwners) recipientIds.add(String(eo));
    }
    for (const rid of recipientIds) {
      const user = await guild.client?.users?.fetch(rid).catch(() => null);
      if (user && typeof user.send === 'function') {
        await user.send({ embeds: [embed] }).catch(() => {});
      }
    }
  }
}

async function lockChannel(channel, reason = 'Channel locked by staff') {
  if (!channel?.guild || !channel.permissionOverwrites) return false;
  await channel.permissionOverwrites.edit(channel.guild.roles.everyone, {
    SendMessages: false,
    AddReactions: false
  }, { reason });
  return true;
}

async function unlockChannel(channel, reason = 'Channel unlocked by staff') {
  if (!channel?.guild || !channel.permissionOverwrites) return false;
  await channel.permissionOverwrites.edit(channel.guild.roles.everyone, {
    SendMessages: null,
    AddReactions: null
  }, { reason });
  return true;
}

async function startServerLockdown(guild, { reason = 'Emergency server lockdown', moderatorId = '', pauseInvites = false, isPanic = false } = {}) {
  const settings = await db.guilds.get(guild.id);
  const lockedChannelIds = [];
  for (const ch of guild.channels.cache.values()) {
    if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
      try {
        await lockChannel(ch, reason);
        lockedChannelIds.push(String(ch.id));
      } catch {}
    }
  }
  if (pauseInvites && typeof guild.disableInvites === 'function') {
    await guild.disableInvites(true, reason).catch(() => {});
  }
  const secPatch = { ...(settings.security || {}) };
  if (isPanic) {
    secPatch.panicMode = {
      active: true,
      activatedAt: Date.now(),
      activatedBy: String(moderatorId || ''),
      reason,
      lockedChannelIds
    };
  } else {
    secPatch.lockdown = {
      active: true,
      lockedChannelIds,
      reason,
      lockedAt: Date.now()
    };
  }
  await db.guilds.update(guild.id, { security: secPatch });
  const sec = getNormalizedSecurity({ ...settings, security: secPatch });
  await sendSecurityAlert({
    guild,
    title: isPanic ? 'Panic Mode Activated' : 'Server Lockdown Activated',
    description: `${isPanic ? 'Emergency panic lockdown engaged' : 'Server locked down'} across **${lockedChannelIds.length}** channel(s).\n**Reason:** ${reason}`,
    color: '#EF4444',
    actorId: moderatorId,
    eventType: isPanic ? 'PANIC_START' : 'LOCKDOWN_START',
    actionTaken: `locked_${lockedChannelIds.length}_channels`,
    sec,
    dmOwner: isPanic
  });
  return { lockedChannelIds, pausedInvites: Boolean(pauseInvites) };
}

async function endServerLockdown(guild, { reason = 'Lockdown lifted', moderatorId = '', isPanic = false } = {}) {
  const settings = await db.guilds.get(guild.id);
  const sec = getNormalizedSecurity(settings);
  const ids = isPanic
    ? (sec.panicMode.lockedChannelIds.length > 0 ? sec.panicMode.lockedChannelIds : sec.lockdown.lockedChannelIds)
    : sec.lockdown.lockedChannelIds;

  let unlockedCount = 0;
  for (const cid of ids) {
    const ch = guild.channels.cache.get(String(cid));
    if (ch) {
      await unlockChannel(ch, reason).then(() => { unlockedCount++; }).catch(() => {});
    }
  }
  if (isPanic && typeof guild.disableInvites === 'function') {
    await guild.disableInvites(false, reason).catch(() => {});
  }
  const secPatch = { ...(settings.security || {}) };
  if (isPanic) {
    secPatch.panicMode = { active: false, activatedAt: 0, activatedBy: '', reason: '', lockedChannelIds: [] };
  } else {
    secPatch.lockdown = { active: false, lockedChannelIds: [], reason: '', lockedAt: 0 };
  }
  await db.guilds.update(guild.id, { security: secPatch });
  await sendSecurityAlert({
    guild,
    title: isPanic ? 'Panic Mode Ended' : 'Server Lockdown Lifted',
    description: `Restored permissions on **${unlockedCount}** channel(s).\n**Reason:** ${reason}`,
    color: '#10B981',
    actorId: moderatorId,
    eventType: isPanic ? 'PANIC_END' : 'LOCKDOWN_END',
    actionTaken: `unlocked_${unlockedCount}_channels`,
    sec
  });
  return { unlockedCount };
}

/**
 * Basic Anti-Raid + Account Age Filter executed on guildMemberAdd.
 */
async function handleMemberJoinSecurity(member) {
  if (!member?.guild || !member.user) return { triggered: false };
  const guild = member.guild;
  const settings = await db.guilds.get(guild.id);
  const isPremium = await db.premiumStatus.isActive(guild.id);
  const sec = getNormalizedSecurity(settings);
  if (!sec.enabled) return { triggered: false };

  if (isWhitelisted(guild, member, 'antiRaid', sec, isPremium)) {
    return { triggered: false, whitelisted: true };
  }

  // 1. Account Age Filter (Basic — Normal & Premium)
  const minDays = sec.antiRaid.minAccountAgeDays;
  if (minDays > 0 && member.user.createdTimestamp) {
    const ageDays = (Date.now() - member.user.createdTimestamp) / (1000 * 60 * 60 * 24);
    if (ageDays < minDays) {
      const action = sec.antiRaid.action === 'alert_only' ? 'alert_only' : (isPremium ? sec.antiRaid.action : 'kick');
      const res = await executePunishment({
        guild,
        member,
        action: action === 'pause_invites' || action === 'slowmode' ? 'kick' : action,
        duration: sec.antiRaid.duration,
        reason: `Account too new (${ageDays.toFixed(1)}d < ${minDays}d minimum)`,
        source: 'anti_raid',
        guildSettings: settings,
        isPremium
      });
      await sendSecurityAlert({
        guild,
        title: 'Account Age Filter Triggered',
        description: `<@${member.id}> (\`${member.user.tag || member.id}\`) joined with account age **${ageDays.toFixed(1)} days** (minimum: **${minDays} days**).`,
        fields: [{ name: 'Action Taken', value: res.summary, inline: true }],
        color: '#F59E0B',
        actorId: member.id,
        eventType: 'ACCOUNT_AGE_FILTER',
        actionTaken: res.executed,
        sec,
        dmOwner: false,
        isPremium
      });
      return { triggered: true, type: 'account_age', result: res };
    }
  }

  // 2. Join-Rate Surge Anti-Raid Detection
  if (!sec.antiRaid.enabled) return { triggered: false };
  const now = Date.now();
  const windowMs = sec.antiRaid.windowSeconds * 1000;
  const list = (joinRateWindows.get(guild.id) || []).filter(t => now - t <= windowMs);
  list.push(now);
  joinRateWindows.set(guild.id, list);

  if (list.length < sec.antiRaid.maxJoins) return { triggered: false };

  const raidAction = sec.antiRaid.action || 'alert_only';
  let actionSummary = raidAction;

  if (raidAction === 'pause_invites' || (isPremium && sec.antiRaid.autoPauseInvites)) {
    if (typeof guild.disableInvites === 'function') {
      await guild.disableInvites(true, 'Anti-Raid join surge detected').catch(() => {});
    }
    actionSummary = 'Invites paused';
  }
  if (raidAction === 'slowmode') {
    for (const ch of guild.channels.cache.values()) {
      if (ch.type === ChannelType.GuildText && typeof ch.setRateLimitPerUser === 'function') {
        await ch.setRateLimitPerUser(sec.antiRaid.slowmodeSeconds || 10, 'Anti-Raid slowmode').catch(() => {});
      }
    }
    actionSummary = `Slowmode (${sec.antiRaid.slowmodeSeconds || 10}s) enabled`;
  } else if (raidAction === 'kick' || raidAction === 'ban' || raidAction === 'quarantine') {
    const res = await executePunishment({
      guild,
      member,
      action: raidAction,
      duration: sec.antiRaid.duration,
      reason: `Anti-Raid surge (${list.length} joins in ${sec.antiRaid.windowSeconds}s)`,
      source: 'anti_raid',
      guildSettings: settings,
      isPremium
    });
    actionSummary = res.summary;
  } else if (raidAction === 'panic' && isPremium) {
    await startServerLockdown(guild, {
      reason: `Auto-Panic: Raid surge (${list.length} joins in ${sec.antiRaid.windowSeconds}s)`,
      pauseInvites: true,
      isPanic: true
    });
    actionSummary = 'Panic Mode triggered';
  }

  await sendSecurityAlert({
    guild,
    title: 'Anti-Raid Surge Detected',
    description: `Detected **${list.length} joins** in **${sec.antiRaid.windowSeconds}s** (limit: ${sec.antiRaid.maxJoins}).`,
    fields: [
      { name: 'Trigger Member', value: `<@${member.id}> (\`${member.id}\`)`, inline: true },
      { name: 'Action Taken', value: actionSummary, inline: true }
    ],
    color: '#EF4444',
    actorId: member.id,
    eventType: 'ANTI_RAID_SURGE',
    actionTaken: raidAction,
    sec,
    dmOwner: true,
    isPremium
  });

  return { triggered: true, type: 'join_surge', count: list.length, action: actionSummary };
}

/**
 * Heat-Based AutoMod Scoring (Premium).
 */
async function recordHeatAndCheck({ message, points = 2, reason = 'Suspicious activity', guildSettings = null, isPremium = false }) {
  if (!isPremium || !message?.guild || !message?.author) return { triggered: false };
  const settings = guildSettings || await db.guilds.get(message.guild.id);
  const sec = getNormalizedSecurity(settings);
  if (!sec.heat.enabled) return { triggered: false };

  const key = `${message.guild.id}:${message.author.id}`;
  const now = Date.now();
  const state = userHeatState.get(key) || { heat: 0, lastAt: now, strikes: 0 };
  const elapsedSec = Math.max(0, (now - state.lastAt) / 1000);
  const decay = (elapsedSec / sec.heat.cooldownSeconds) * sec.heat.threshold;
  state.heat = Math.max(0, state.heat - decay) + Number(points || 1);
  state.lastAt = now;

  if (state.heat < sec.heat.threshold) {
    userHeatState.set(key, state);
    return { triggered: false, heat: state.heat };
  }

  state.strikes += 1;
  state.heat = 0;
  userHeatState.set(key, state);

  const timeoutMin = Math.min(40320, Math.round(sec.heat.baseTimeoutMinutes * Math.pow(sec.heat.progressiveMultiplier, state.strikes - 1)));
  const duration = `${timeoutMin}m`;
  const res = await executePunishment({
    guild: message.guild,
    member: message.member,
    message,
    action: 'timeout',
    duration,
    reason: `Heat AutoMod threshold exceeded (${reason}) [strike #${state.strikes}]`,
    source: 'heat_automod',
    guildSettings: settings,
    isPremium: true
  });

  await sendSecurityAlert({
    guild: message.guild,
    title: 'Heat-Based AutoMod Triggered',
    description: `<@${message.author.id}> exceeded the dynamic heat threshold.`,
    fields: [
      { name: 'Strike', value: `#${state.strikes}`, inline: true },
      { name: 'Action', value: res.summary, inline: true },
      { name: 'Reason', value: reason, inline: false }
    ],
    color: '#F59E0B',
    actorId: message.author.id,
    eventType: 'HEAT_AUTOMOD',
    actionTaken: `timeout_${duration}`,
    sec,
    isPremium: true
  });

  return { triggered: true, strike: state.strikes, duration, result: res };
}

/**
 * Anti-Nuke Real-Time Audit Log Protection (Premium).
 */
async function checkAntiNukeEvent({ guild, eventType, actorId, targetId = '', reason = '', guildSettings = null }) {
  if (!guild || !actorId) return { triggered: false };
  const isPremium = await db.premiumStatus.isActive(guild.id);
  if (!isPremium) return { triggered: false };

  const settings = guildSettings || await db.guilds.get(guild.id);
  const sec = getNormalizedSecurity(settings);
  if (!sec.enabled || !sec.antiNuke.enabled) return { triggered: false };

  if (isWhitelisted(guild, actorId, 'antiNuke', sec, true)) {
    return { triggered: false, whitelisted: true };
  }

  const limit = sec.antiNuke.limits[eventType] || { max: 2, windowSeconds: 15 };
  const key = `${guild.id}:${actorId}:${eventType}`;
  const now = Date.now();
  const windowMs = limit.windowSeconds * 1000;
  const hits = (antiNukeWindows.get(key) || []).filter(t => now - t <= windowMs);
  hits.push(now);
  antiNukeWindows.set(key, hits);

  if (hits.length < limit.max) return { triggered: false, count: hits.length };
  antiNukeWindows.delete(key);

  const actorMember = guild.members.cache.get(String(actorId)) ||
    await guild.members.fetch(String(actorId)).catch(() => null);

  const action = sec.antiNuke.action || 'quarantine';
  const res = await executePunishment({
    guild,
    member: actorMember,
    user: { id: String(actorId) },
    action,
    duration: '24h',
    reason: `Anti-Nuke: ${eventType} (${hits.length} actions in ${limit.windowSeconds}s)${reason ? ` — ${reason}` : ''}`,
    source: 'anti_nuke',
    guildSettings: settings,
    isPremium: true
  });

  if (sec.antiNuke.autoPanic && !sec.panicMode.active) {
    await startServerLockdown(guild, {
      reason: `Auto-Panic triggered by Anti-Nuke (${eventType})`,
      moderatorId: guild.client?.user?.id || '',
      pauseInvites: true,
      isPanic: true
    });
  }

  await sendSecurityAlert({
    guild,
    title: 'Anti-Nuke Protection Triggered',
    description: `User <@${actorId}> (\`${actorId}\`) exceeded the **${eventType}** threshold (**${hits.length}/${limit.max}** in ${limit.windowSeconds}s).`,
    fields: [
      { name: 'Event', value: eventType, inline: true },
      { name: 'Target', value: targetId ? `\`${targetId}\`` : 'N/A', inline: true },
      { name: 'Action Taken', value: res.summary, inline: true }
    ],
    color: '#EF4444',
    actorId: String(actorId),
    eventType: `ANTINUKE_${eventType.toUpperCase()}`,
    actionTaken: res.executed,
    sec,
    dmOwner: true,
    isPremium: true
  });

  return { triggered: true, eventType, count: hits.length, result: res };
}

function hasAddedDangerousPerms(oldRole, newRole) {
  if (!oldRole?.permissions || !newRole?.permissions) return [];
  const added = [];
  for (const flag of DANGEROUS_PERM_FLAGS) {
    if (!oldRole.permissions.has(flag) && newRole.permissions.has(flag)) {
      const names = new PermissionsBitField(flag).toArray();
      if (names[0]) added.push(names[0]);
    }
  }
  return added;
}

/**
 * Create a structural backup snapshot (roles, channels, categories, permission overwrites).
 */
async function createGuildSnapshot(guild, name = '', createdBy = '') {
  if (!guild) throw new Error('Guild is unavailable.');
  const roles = Array.from(guild.roles.cache.values())
    .filter(r => r.id !== guild.id && !r.managed)
    .sort((a, b) => a.position - b.position)
    .map(r => ({
      name: r.name,
      color: r.color || 0,
      hoist: Boolean(r.hoist),
      mentionable: Boolean(r.mentionable),
      permissions: r.permissions ? r.permissions.bitfield.toString() : '0',
      position: r.position
    }));

  const channels = Array.from(guild.channels.cache.values())
    .sort((a, b) => (a.position || 0) - (b.position || 0))
    .map(ch => ({
      name: ch.name,
      type: ch.type,
      topic: ch.topic || '',
      nsfw: Boolean(ch.nsfw),
      rateLimitPerUser: Number(ch.rateLimitPerUser || 0),
      bitrate: ch.bitrate || null,
      userLimit: ch.userLimit || null,
      parentName: ch.parent ? ch.parent.name : null,
      position: Number(ch.position || 0),
      overwrites: ch.permissionOverwrites?.cache
        ? Array.from(ch.permissionOverwrites.cache.values())
          .filter(ow => ow.type === 0)
          .map(ow => {
            const role = guild.roles.cache.get(ow.id);
            return role ? {
              roleName: ow.id === guild.id ? '@everyone' : role.name,
              allow: ow.allow.bitfield.toString(),
              deny: ow.deny.bitfield.toString()
            } : null;
          }).filter(Boolean)
        : []
    }));

  return db.snapshots.create({
    guildId: guild.id,
    name: name || `Snapshot ${new Date().toISOString().replace('T', ' ').slice(0, 16)}`,
    roles,
    channels,
    createdBy
  });
}

/**
 * Restore missing roles and channels from a structural snapshot (non-destructive).
 */
async function restoreGuildSnapshot(guild, snapshot) {
  if (!guild || !snapshot) throw new Error('Guild or snapshot missing.');
  let rolesCreated = 0;
  let categoriesCreated = 0;
  let channelsCreated = 0;

  const roleByName = new Map();
  for (const r of guild.roles.cache.values()) {
    roleByName.set(r.id === guild.id ? '@everyone' : r.name, r);
  }

  for (const rd of (snapshot.roles || [])) {
    if (roleByName.has(rd.name)) continue;
    try {
      const created = await guild.roles.create({
        name: rd.name,
        color: rd.color || 0,
        hoist: Boolean(rd.hoist),
        mentionable: Boolean(rd.mentionable),
        permissions: BigInt(rd.permissions || '0'),
        reason: `Restored from snapshot "${snapshot.name}"`
      });
      roleByName.set(created.name, created);
      rolesCreated++;
    } catch (err) {
      logger.warn(`Snapshot restore skipped role "${rd.name}": ${err.message}`, 'SNAPSHOT');
    }
  }

  const mapOverwrites = (ows = []) => ows.map(ow => {
    const target = roleByName.get(ow.roleName);
    if (!target) return null;
    return {
      id: target.id,
      allow: BigInt(ow.allow || '0'),
      deny: BigInt(ow.deny || '0')
    };
  }).filter(Boolean);

  const catByName = new Map();
  for (const ch of guild.channels.cache.values()) {
    if (ch.type === ChannelType.GuildCategory) catByName.set(ch.name, ch);
  }

  // First pass: Categories
  for (const cd of (snapshot.channels || []).filter(c => c.type === ChannelType.GuildCategory)) {
    if (catByName.has(cd.name)) continue;
    try {
      const created = await guild.channels.create({
        name: cd.name,
        type: ChannelType.GuildCategory,
        permissionOverwrites: mapOverwrites(cd.overwrites),
        reason: `Restored from snapshot "${snapshot.name}"`
      });
      catByName.set(created.name, created);
      categoriesCreated++;
    } catch {}
  }

  // Second pass: Text / Voice / Announcement / Stage / Forum channels
  for (const cd of (snapshot.channels || []).filter(c => c.type !== ChannelType.GuildCategory)) {
    const exists = guild.channels.cache.find(c => c.name === cd.name && c.type === cd.type);
    if (exists) continue;
    try {
      const payload = {
        name: cd.name,
        type: cd.type,
        parent: cd.parentName ? catByName.get(cd.parentName)?.id : undefined,
        permissionOverwrites: mapOverwrites(cd.overwrites),
        reason: `Restored from snapshot "${snapshot.name}"`
      };
      if (cd.topic) payload.topic = cd.topic;
      if (typeof cd.nsfw === 'boolean') payload.nsfw = cd.nsfw;
      if (cd.rateLimitPerUser) payload.rateLimitPerUser = cd.rateLimitPerUser;
      if (cd.bitrate) payload.bitrate = cd.bitrate;
      if (cd.userLimit) payload.userLimit = cd.userLimit;
      await guild.channels.create(payload);
      channelsCreated++;
    } catch (err) {
      logger.warn(`Snapshot restore skipped channel "${cd.name}": ${err.message}`, 'SNAPSHOT');
    }
  }

  await db.securityEvents.log({
    guildId: guild.id,
    eventType: 'SNAPSHOT_RESTORED',
    actionTaken: 'restore',
    details: { snapshotId: snapshot.id, name: snapshot.name, rolesCreated, categoriesCreated, channelsCreated }
  });

  return { rolesCreated, categoriesCreated, channelsCreated };
}

module.exports = {
  DANGEROUS_PERM_FLAGS,
  isOwnerOrExtraOwner,
  isWhitelisted,
  sendSecurityAlert,
  lockChannel,
  unlockChannel,
  startServerLockdown,
  endServerLockdown,
  handleMemberJoinSecurity,
  recordHeatAndCheck,
  checkAntiNukeEvent,
  hasAddedDangerousPerms,
  createGuildSnapshot,
  restoreGuildSnapshot
};
