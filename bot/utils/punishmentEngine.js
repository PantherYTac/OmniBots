/**
 * Unified Customizable Punishment Engine & Warn Escalation Ladder
 * Supports: delete, warn, timeout, kick, ban, alert_only
 * Premium unlocks: quarantine (saves & restores roles in DB), strip_roles
 * Zero bot branding in all outgoing Discord messages/embeds.
 */

const { PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
const { db } = require('../../shared');
const { parseDuration } = require('../../shared/utils/helpers');
const logger = require('../../shared/utils/logger');

const BASIC_PUNISHMENTS = ['delete', 'warn', 'timeout', 'kick', 'ban', 'alert_only'];
const PREMIUM_PUNISHMENTS = ['quarantine', 'strip_roles'];
const ALL_PUNISHMENTS = [...BASIC_PUNISHMENTS, ...PREMIUM_PUNISHMENTS];

const DEFAULT_RULE_PUNISHMENTS = {
  invite: { action: 'delete', duration: '10m' },
  link: { action: 'delete', duration: '10m' },
  banned_word: { action: 'warn', duration: '10m' },
  mass_mention: { action: 'timeout', duration: '15m' },
  emoji_spam: { action: 'delete', duration: '5m' },
  spam_flood: { action: 'timeout', duration: '10m' }
};

const DEFAULT_ESCALATION_LADDER = [
  { id: 'esc_1', warns: 3, action: 'timeout', duration: '1h', reason: 'Reached 3 warnings' },
  { id: 'esc_2', warns: 5, action: 'kick', duration: '', reason: 'Reached 5 warnings' },
  { id: 'esc_3', warns: 7, action: 'ban', duration: '', reason: 'Reached 7 warnings' }
];

const DEFAULT_ANTINUKE_LIMITS = {
  channelDelete: { max: 2, windowSeconds: 15 },
  channelCreate: { max: 3, windowSeconds: 15 },
  roleDelete: { max: 2, windowSeconds: 15 },
  roleCreate: { max: 3, windowSeconds: 15 },
  dangerousPerms: { max: 1, windowSeconds: 30 },
  memberBan: { max: 3, windowSeconds: 20 },
  memberKick: { max: 3, windowSeconds: 20 },
  webhookSpam: { max: 3, windowSeconds: 15 },
  botAdd: { max: 1, windowSeconds: 30 },
  everyoneFlood: { max: 3, windowSeconds: 15 }
};

function getNormalizedSecurity(guildSettings = {}) {
  const sec = guildSettings.security && typeof guildSettings.security === 'object' ? guildSettings.security : {};
  const wl = sec.whitelist && typeof sec.whitelist === 'object' ? sec.whitelist : {};
  const wlByMod = wl.byModule && typeof wl.byModule === 'object' ? wl.byModule : {};
  const ar = sec.antiRaid && typeof sec.antiRaid === 'object' ? sec.antiRaid : {};
  const an = sec.antiNuke && typeof sec.antiNuke === 'object' ? sec.antiNuke : {};
  const q = sec.quarantine && typeof sec.quarantine === 'object' ? sec.quarantine : {};
  const panic = sec.panicMode && typeof sec.panicMode === 'object' ? sec.panicMode : {};
  const lock = sec.lockdown && typeof sec.lockdown === 'object' ? sec.lockdown : {};
  const ver = guildSettings.verification && typeof guildSettings.verification === 'object' ? guildSettings.verification : {};
  const snap = sec.snapshots && typeof sec.snapshots === 'object' ? sec.snapshots : {};
  const automod = guildSettings.automod && typeof guildSettings.automod === 'object' ? guildSettings.automod : {};
  const heat = automod.heat && typeof automod.heat === 'object' ? automod.heat : {};

  const rulePunishments = { ...DEFAULT_RULE_PUNISHMENTS };
  if (automod.rulePunishments && typeof automod.rulePunishments === 'object') {
    for (const key of Object.keys(DEFAULT_RULE_PUNISHMENTS)) {
      const rp = automod.rulePunishments[key];
      if (rp && typeof rp === 'object' && ALL_PUNISHMENTS.includes(rp.action)) {
        rulePunishments[key] = { action: rp.action, duration: String(rp.duration || DEFAULT_RULE_PUNISHMENTS[key].duration || '10m') };
      }
    }
  }

  const rawEsc = Array.isArray(automod.escalation) && automod.escalation.length > 0
    ? automod.escalation
    : DEFAULT_ESCALATION_LADDER;
  const escalation = rawEsc
    .filter(r => r && Number(r.warns) >= 1 && ALL_PUNISHMENTS.includes(r.action))
    .map((r, i) => ({
      id: String(r.id || `esc_${i + 1}`),
      warns: Math.max(1, parseInt(r.warns, 10) || 1),
      action: r.action,
      duration: String(r.duration || ''),
      reason: String(r.reason || `Reached ${r.warns} warnings`)
    }))
    .sort((a, b) => a.warns - b.warns);

  const limits = {};
  for (const [k, def] of Object.entries(DEFAULT_ANTINUKE_LIMITS)) {
    const src = an.limits && an.limits[k];
    limits[k] = {
      max: Math.max(1, parseInt(src?.max, 10) || def.max),
      windowSeconds: Math.max(5, Math.min(300, parseInt(src?.windowSeconds, 10) || def.windowSeconds))
    };
  }

  return {
    enabled: sec.enabled !== false,
    alertChannelId: String(sec.alertChannelId || ''),
    ownerDmAlerts: sec.ownerDmAlerts !== false,
    extraOwners: Array.isArray(sec.extraOwners) ? sec.extraOwners.map(String).filter(Boolean) : [],
    whitelist: {
      users: Array.isArray(wl.users) ? wl.users.map(String).filter(Boolean) : [],
      roles: Array.isArray(wl.roles) ? wl.roles.map(String).filter(Boolean) : [],
      byModule: {
        automod: {
          users: Array.isArray(wlByMod.automod?.users) ? wlByMod.automod.users.map(String).filter(Boolean) : [],
          roles: Array.isArray(wlByMod.automod?.roles) ? wlByMod.automod.roles.map(String).filter(Boolean) : []
        },
        antiRaid: {
          users: Array.isArray(wlByMod.antiRaid?.users) ? wlByMod.antiRaid.users.map(String).filter(Boolean) : [],
          roles: Array.isArray(wlByMod.antiRaid?.roles) ? wlByMod.antiRaid.roles.map(String).filter(Boolean) : []
        },
        antiNuke: {
          users: Array.isArray(wlByMod.antiNuke?.users) ? wlByMod.antiNuke.users.map(String).filter(Boolean) : [],
          roles: Array.isArray(wlByMod.antiNuke?.roles) ? wlByMod.antiNuke.roles.map(String).filter(Boolean) : []
        }
      }
    },
    antiRaid: {
      enabled: Boolean(ar.enabled),
      maxJoins: Math.max(2, parseInt(ar.maxJoins, 10) || 8),
      windowSeconds: Math.max(3, Math.min(120, parseInt(ar.windowSeconds, 10) || 10)),
      action: String(ar.action || 'alert_only'),
      duration: String(ar.duration || '15m'),
      minAccountAgeDays: Math.max(0, parseInt(ar.minAccountAgeDays, 10) || 0),
      autoPauseInvites: Boolean(ar.autoPauseInvites),
      slowmodeSeconds: Math.max(0, Math.min(21600, parseInt(ar.slowmodeSeconds, 10) || 10))
    },
    antiNuke: {
      enabled: Boolean(an.enabled),
      action: ALL_PUNISHMENTS.includes(an.action) ? an.action : 'quarantine',
      autoPanic: Boolean(an.autoPanic),
      limits
    },
    quarantine: {
      enabled: q.enabled !== false,
      roleId: String(q.roleId || ''),
      notifyUser: q.notifyUser !== false
    },
    panicMode: {
      active: Boolean(panic.active),
      activatedAt: Number(panic.activatedAt || 0),
      activatedBy: String(panic.activatedBy || ''),
      reason: String(panic.reason || ''),
      lockedChannelIds: Array.isArray(panic.lockedChannelIds) ? panic.lockedChannelIds.map(String) : []
    },
    lockdown: {
      active: Boolean(lock.active),
      lockedChannelIds: Array.isArray(lock.lockedChannelIds) ? lock.lockedChannelIds.map(String) : [],
      reason: String(lock.reason || ''),
      lockedAt: Number(lock.lockedAt || 0)
    },
    verification: {
      enabled: Boolean(ver.enabled),
      mode: ver.mode === 'captcha' ? 'captcha' : 'button',
      channelId: String(ver.channelId || ''),
      verifiedRoleId: String(ver.verifiedRoleId || ''),
      messageId: String(ver.messageId || ''),
      title: String(ver.title || 'Member Verification Gate'),
      description: String(ver.description || 'Verify that you are human to unlock access to server channels.')
    },
    snapshots: {
      autoBackupEnabled: Boolean(snap.autoBackupEnabled),
      maxSnapshots: Math.max(1, Math.min(20, parseInt(snap.maxSnapshots, 10) || 5))
    },
    rulePunishments,
    escalation,
    heat: {
      enabled: Boolean(heat.enabled),
      threshold: Math.max(3, parseInt(heat.threshold, 10) || 10),
      cooldownSeconds: Math.max(5, Math.min(300, parseInt(heat.cooldownSeconds, 10) || 30)),
      progressiveMultiplier: Math.max(1, Math.min(5, Number(heat.progressiveMultiplier) || 2)),
      baseTimeoutMinutes: Math.max(1, Math.min(1440, parseInt(heat.baseTimeoutMinutes, 10) || 10))
    }
  };
}

/**
 * Find or create the managed Quarantine role for a guild and deny write/speak permissions.
 */
async function ensureQuarantineRole(guild, guildSettings = null) {
  const settings = guildSettings || await db.guilds.get(guild.id);
  const sec = getNormalizedSecurity(settings);
  let role = sec.quarantine.roleId ? guild.roles.cache.get(sec.quarantine.roleId) : null;
  if (!role) {
    role = guild.roles.cache.find(r => r.name.toLowerCase() === 'quarantine' && !r.managed);
  }
  if (!role) {
    role = await guild.roles.create({
      name: 'Quarantine',
      color: 0x71717A,
      permissions: [],
      mentionable: false,
      hoist: false,
      reason: 'Auto-created Quarantine isolation role'
    });
    for (const ch of guild.channels.cache.values()) {
      if (ch.permissionOverwrites && typeof ch.permissionOverwrites.edit === 'function') {
        await ch.permissionOverwrites.edit(role, {
          SendMessages: false,
          AddReactions: false,
          Speak: false,
          Connect: false,
          CreatePublicThreads: false,
          CreatePrivateThreads: false
        }).catch(() => {});
      }
    }
    const nextSec = { ...(settings.security || {}), quarantine: { ...(settings.security?.quarantine || {}), roleId: role.id } };
    await db.guilds.update(guild.id, { security: nextSec });
  }
  return role;
}

/**
 * Quarantine a member: save stripped roles to DB, strip removable roles, assign Quarantine role.
 */
async function quarantineMember(guild, member, { reason = 'Security Quarantine', moderatorId = '', source = 'manual', guildSettings = null } = {}) {
  if (!guild || !member) return { ok: false, error: 'Member not found.' };
  const settings = guildSettings || await db.guilds.get(guild.id);
  const qRole = await ensureQuarantineRole(guild, settings);
  const botHighest = guild.members?.me?.roles?.highest?.position ?? 9999;

  const removableRoles = member.roles.cache
    ? Array.from(member.roles.cache.values()).filter(r => r.id !== guild.id && !r.managed && r.id !== qRole.id && r.position < botHighest)
    : [];
  const savedRoleIds = removableRoles.map(r => String(r.id));

  for (const r of removableRoles) {
    await member.roles.remove(r, reason).catch(() => {});
  }
  if (qRole && (!member.roles.cache || !member.roles.cache.has(qRole.id))) {
    await member.roles.add(qRole, reason).catch(() => {});
  }

  const record = await db.quarantine.create({
    guildId: guild.id,
    userId: member.id,
    savedRoles: savedRoleIds,
    reason,
    moderatorId: String(moderatorId || guild.client?.user?.id || ''),
    source
  });

  await db.securityEvents.log({
    guildId: guild.id,
    eventType: 'QUARANTINE',
    actorId: member.id,
    actionTaken: 'quarantine',
    details: { reason, savedRolesCount: savedRoleIds.length, source }
  });

  const sec = getNormalizedSecurity(settings);
  if (sec.quarantine.notifyUser && typeof member.send === 'function') {
    await member.send({
      embeds: [createRichEmbed({
        title: 'Account Quarantined',
        color: '#F59E0B',
        description: `Your roles in **${guild.name}** were temporarily suspended for review.\n**Reason:** ${reason}`,
        module: 'Security',
        guild
      })]
    }).catch(() => {});
  }

  return { ok: true, record, strippedCount: savedRoleIds.length, roleId: qRole.id };
}

/**
 * Restore a quarantined member's saved roles in one click and remove Quarantine role.
 */
async function unquarantineMember(guild, userId, { moderatorId = '', guildSettings = null } = {}) {
  if (!guild || !userId) return { ok: false, error: 'Missing guild or user.' };
  const active = await db.quarantine.getActive(guild.id, userId);
  if (!active) return { ok: false, error: 'No active quarantine record found for this user.' };

  const settings = guildSettings || await db.guilds.get(guild.id);
  const sec = getNormalizedSecurity(settings);
  const member = guild.members.cache.get(String(userId)) || await guild.members.fetch(String(userId)).catch(() => null);
  let restoredCount = 0;

  if (member) {
    if (sec.quarantine.roleId) {
      await member.roles.remove(sec.quarantine.roleId, 'Unquarantined & roles restored').catch(() => {});
    }
    const namedQ = guild.roles.cache.find(r => r.name.toLowerCase() === 'quarantine' && !r.managed);
    if (namedQ) {
      await member.roles.remove(namedQ.id, 'Unquarantined & roles restored').catch(() => {});
    }
    const botHighest = guild.members?.me?.roles?.highest?.position ?? 9999;
    for (const rid of active.savedRoles) {
      const role = guild.roles.cache.get(String(rid));
      if (role && !role.managed && role.id !== guild.id && role.position < botHighest) {
        await member.roles.add(role, 'Restored from Quarantine').then(() => { restoredCount++; }).catch(() => {});
      }
    }
  }

  const updated = await db.quarantine.markRestored(active.id);
  await db.securityEvents.log({
    guildId: guild.id,
    eventType: 'UNQUARANTINE',
    actorId: String(userId),
    actionTaken: 'restore_roles',
    details: { moderatorId: String(moderatorId || ''), restoredCount }
  });

  return { ok: true, record: updated, restoredCount, memberFound: Boolean(member) };
}

/**
 * Strip all removable non-managed roles from a member.
 */
async function stripMemberRoles(guild, member, reason = 'Security role strip') {
  if (!guild || !member) return 0;
  const botHighest = guild.members?.me?.roles?.highest?.position ?? 9999;
  let count = 0;
  const roles = member.roles.cache ? Array.from(member.roles.cache.values()) : [];
  for (const r of roles) {
    if (r.id !== guild.id && !r.managed && r.position < botHighest) {
      await member.roles.remove(r, reason).then(() => { count++; }).catch(() => {});
    }
  }
  return count;
}

/**
 * Execute a single customizable punishment action.
 */
async function executePunishment({
  guild,
  member = null,
  user = null,
  message = null,
  action = 'delete',
  duration = '10m',
  reason = 'Rule violation',
  source = 'automod',
  guildSettings = null,
  isPremium = false,
  moderatorId = ''
}) {
  if (!guild) return { executed: 'none', totalWarns: 0 };
  const targetUserId = member?.id || user?.id || message?.author?.id;
  const settings = guildSettings || await db.guilds.get(guild.id);
  let effAction = ALL_PUNISHMENTS.includes(action) ? action : 'delete';
  let downgraded = false;

  if (PREMIUM_PUNISHMENTS.includes(effAction) && !isPremium) {
    logger.warn(`Punishment "${effAction}" requires Premium on guild ${guild.id}; falling back to timeout.`, 'SECURITY');
    effAction = 'timeout';
    downgraded = true;
  }

  let totalWarns = 0;
  let summary = effAction;

  // Always delete offending message for delete/warn/timeout/kick/ban/quarantine/strip_roles when provided
  if (message && message.deletable && effAction !== 'alert_only') {
    await message.delete().catch(() => {});
  }

  try {
    if (effAction === 'alert_only') {
      summary = 'Alert only';
    } else if (effAction === 'delete') {
      summary = 'Message deleted';
    } else if (effAction === 'warn' && targetUserId) {
      await db.infractions.add({
        guildId: guild.id,
        userId: String(targetUserId),
        moderatorId: String(moderatorId || guild.client?.user?.id || ''),
        type: 'warn',
        reason: `[${source.toUpperCase()}] ${reason}`
      });
      totalWarns = await db.infractions.count(guild.id, String(targetUserId), 'warn');
      summary = `Warning #${totalWarns}`;
    } else if (effAction === 'timeout' && member?.moderatable) {
      const ms = parseDuration(duration || '10m') || 10 * 60 * 1000;
      await member.timeout(ms, reason);
      summary = `Timed out (${duration || '10m'})${downgraded ? ' [fallback]' : ''}`;
    } else if (effAction === 'kick' && member?.kickable) {
      await member.kick(reason);
      summary = 'Kicked from server';
    } else if (effAction === 'ban' && targetUserId) {
      await guild.members.ban(String(targetUserId), { reason });
      summary = 'Banned from server';
    } else if (effAction === 'quarantine' && member) {
      const res = await quarantineMember(guild, member, { reason, moderatorId, source, guildSettings: settings });
      summary = res.ok ? `Quarantined (${res.strippedCount} roles saved)` : 'Quarantine failed';
    } else if (effAction === 'strip_roles' && member) {
      const count = await stripMemberRoles(guild, member, reason);
      summary = `Stripped ${count} role(s)`;
    }
  } catch (err) {
    logger.warn(`Failed executing punishment "${effAction}" on ${targetUserId}: ${err.message}`, 'SECURITY');
    summary = `${effAction} (failed: ${err.message})`;
  }

  return { executed: effAction, summary, totalWarns, downgraded };
}

/**
 * Evaluate the Warn Escalation Ladder after a warning is added.
 */
async function evaluateWarnEscalation({ guild, member, totalWarns, guildSettings = null, isPremium = false, moderatorId = '', reason = '' }) {
  if (!guild || !member || !totalWarns) return null;
  const settings = guildSettings || await db.guilds.get(guild.id);
  const sec = getNormalizedSecurity(settings);
  const sortedDesc = [...sec.escalation].sort((a, b) => b.warns - a.warns);
  const matched = sortedDesc.find(r => totalWarns >= r.warns);
  if (!matched) return null;

  const escReason = matched.reason || `Auto-Escalation: reached ${totalWarns} warnings${reason ? ` (${reason})` : ''}`;
  const res = await executePunishment({
    guild,
    member,
    action: matched.action,
    duration: matched.duration || '1h',
    reason: escReason,
    source: 'escalation',
    guildSettings: settings,
    isPremium,
    moderatorId
  });
  return { rule: matched, result: res };
}

module.exports = {
  BASIC_PUNISHMENTS,
  PREMIUM_PUNISHMENTS,
  ALL_PUNISHMENTS,
  DEFAULT_RULE_PUNISHMENTS,
  DEFAULT_ESCALATION_LADDER,
  DEFAULT_ANTINUKE_LIMITS,
  getNormalizedSecurity,
  ensureQuarantineRole,
  quarantineMember,
  unquarantineMember,
  stripMemberRoles,
  executePunishment,
  evaluateWarnEscalation
};
