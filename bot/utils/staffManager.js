/**
 * Essential Staff Management Engine
 * Handles Staff Hierarchy, Roster resolution, Leave of Absence (LOA) role automation,
 * Shift Clock-In/Out, and Promote/Demote/Warn auditing.
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { db } = require('../../shared');
const logger = require('../../shared/utils/logger');

/**
 * Format duration in milliseconds to compact readable form (e.g. 2h 15m)
 */
function formatElapsedDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

/**
 * Post an audit embed to the configured staff log channel
 */
async function postStaffLogEmbed(guild, staffConfig, { title, description, color = '#6366F1', fields = [], components = [] }) {
  try {
    if (!guild || !staffConfig?.logChannelId) return null;
    const chan = guild.channels.cache.get(staffConfig.logChannelId);
    if (!chan || !chan.isTextBased()) return null;

    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(description)
      .setColor(color)
      .setTimestamp();

    if (fields.length > 0) embed.addFields(fields);

    return await chan.send({ embeds: [embed], components }).catch(() => null);
  } catch {
    return null;
  }
}

/**
 * Approve or Deny an LOA request and update Discord "On Leave" role automatically
 */
async function reviewLeaveRequest({ guild, leaveId, decision, actorId, actorTag }) {
  const leave = await db.staffLeaves.get(leaveId);
  if (!leave) return { ok: false, error: 'Leave request not found.' };
  if (leave.status !== 'pending') {
    return { ok: false, error: `Leave request is already ${leave.status}.` };
  }

  const staffCfg = await db.staffConfig.get(leave.guildId);
  const now = Date.now();

  if (decision === 'approved') {
    const startsAt = now;
    const expiresAt = now + (Number(leave.durationMs) || 86400000);
    let roleAssigned = false;

    if (guild && staffCfg.onLeaveRoleId) {
      const member = await guild.members.fetch(leave.userId).catch(() => null);
      const role = guild.roles.cache.get(staffCfg.onLeaveRoleId);
      if (member && role) {
        await member.roles.add(role, `LOA Approved (${leave.durationStr})`).then(() => {
          roleAssigned = true;
        }).catch(() => {});
      }
    }

    const updated = await db.staffLeaves.update(leaveId, {
      status: 'approved',
      startsAt,
      expiresAt,
      reviewedBy: actorId,
      reviewedByTag: actorTag,
      reviewedAt: now,
      roleAssigned,
      roleRemoved: false
    });

    await db.staffActions.log({
      guildId: leave.guildId,
      actionType: 'LOA_APPROVE',
      actorId,
      actorTag,
      targetId: leave.userId,
      targetTag: leave.userTag,
      details: `Approved ${leave.durationStr} leave (${leave.reason})`
    });

    if (guild) {
      await postStaffLogEmbed(guild, staffCfg, {
        title: 'Leave of Absence Approved',
        color: '#10B981',
        description: `<@${leave.userId}> (**${leave.userTag}**) is now on approved leave for **${leave.durationStr}**.`,
        fields: [
          { name: 'Approved By', value: actorTag || 'Manager', inline: true },
          { name: 'Expires', value: `<t:${Math.floor(expiresAt / 1000)}:R>`, inline: true },
          { name: 'Reason', value: leave.reason || 'Not specified', inline: false }
        ]
      });
    }

    return { ok: true, leave: updated };
  }

  // Denied
  const updated = await db.staffLeaves.update(leaveId, {
    status: 'denied',
    reviewedBy: actorId,
    reviewedByTag: actorTag,
    reviewedAt: now
  });

  await db.staffActions.log({
    guildId: leave.guildId,
    actionType: 'LOA_DENY',
    actorId,
    actorTag,
    targetId: leave.userId,
    targetTag: leave.userTag,
    details: `Denied ${leave.durationStr} leave (${leave.reason})`
  });

  if (guild) {
    await postStaffLogEmbed(guild, staffCfg, {
      title: 'Leave of Absence Denied',
      color: '#EF4444',
      description: `Leave request from <@${leave.userId}> (**${leave.userTag}**) was denied.`,
      fields: [
        { name: 'Reviewed By', value: actorTag || 'Manager', inline: true },
        { name: 'Requested Duration', value: leave.durationStr, inline: true }
      ]
    });
  }

  return { ok: true, leave: updated };
}

/**
 * Periodic Worker: Expire completed LOAs and remove the "On Leave" Discord role automatically
 */
async function processExpiredLeaves(client) {
  try {
    const activeLeaves = await db.staffLeaves.listAllActiveApproved();
    const now = Date.now();

    for (const leave of activeLeaves) {
      if (!leave.expiresAt || now < leave.expiresAt) continue;

      const guild = client?.guilds?.cache?.get(leave.guildId);
      if (!guild) continue; // Handled by the client serving this guild

      const staffCfg = await db.staffConfig.get(leave.guildId);
      if (staffCfg.onLeaveRoleId) {
        const member = await guild.members.fetch(leave.userId).catch(() => null);
        const role = guild.roles.cache.get(staffCfg.onLeaveRoleId);
        if (member && role && member.roles.cache.has(role.id)) {
          await member.roles.remove(role, 'LOA Duration Expired').catch(() => {});
        }
      }

      await db.staffLeaves.update(leave.id, {
        status: 'expired',
        roleRemoved: true
      });

      await db.staffActions.log({
        guildId: leave.guildId,
        actionType: 'LOA_EXPIRE',
        actorId: client.user?.id || 'system',
        actorTag: client.user?.tag || 'System',
        targetId: leave.userId,
        targetTag: leave.userTag,
        details: `LOA (${leave.durationStr}) expired and On Leave role removed automatically.`
      });

      await postStaffLogEmbed(guild, staffCfg, {
        title: 'Leave of Absence Completed',
        color: '#6366F1',
        description: `<@${leave.userId}> (**${leave.userTag}**) has returned from leave. The On Leave role has been removed automatically.`
      });
    }
  } catch (err) {
    logger.error('Error processing expired staff LOAs', err, 'STAFF');
  }
}

/**
 * Build live Staff Roster grouped by configured hierarchy tiers
 */
async function getGuildStaffRoster(guild) {
  const staffCfg = await db.staffConfig.get(guild.id);
  const leaves = await db.staffLeaves.list(guild.id);
  const shifts = await db.staffShifts.list(guild.id, 200);
  const now = Date.now();

  const activeLeaveUserIds = new Set(
    leaves.filter(l => l.status === 'approved' && l.expiresAt > now).map(l => l.userId)
  );
  const activeShiftUserIds = new Set(
    shifts.filter(s => s.status === 'active').map(s => s.userId)
  );

  // Sum completed shift minutes per user
  const shiftMsMap = new Map();
  for (const s of shifts) {
    if (s.status === 'completed' && s.durationMs) {
      shiftMsMap.set(s.userId, (shiftMsMap.get(s.userId) || 0) + s.durationMs);
    }
  }

  const tiers = (staffCfg.hierarchy || []).slice().sort((a, b) => (b.order || 0) - (a.order || 0));
  const seenMembers = new Set();
  const rosterTiers = [];

  for (const tier of tiers) {
    const members = [];
    if (tier.roleId && guild?.roles?.cache?.has(tier.roleId)) {
      const role = guild.roles.cache.get(tier.roleId);
      for (const m of role.members.values()) {
        if (m.user.bot || seenMembers.has(m.id)) continue;
        seenMembers.add(m.id);
        members.push({
          userId: m.id,
          username: m.user.username,
          tag: m.user.tag,
          avatar: m.user.displayAvatarURL ? m.user.displayAvatarURL({ size: 64 }) : null,
          onLeave: activeLeaveUserIds.has(m.id) || (staffCfg.onLeaveRoleId && m.roles.cache.has(staffCfg.onLeaveRoleId)),
          onShift: activeShiftUserIds.has(m.id),
          totalShiftFormatted: formatElapsedDuration(shiftMsMap.get(m.id) || 0)
        });
      }
    }
    rosterTiers.push({
      ...tier,
      members
    });
  }

  return { config: staffCfg, rosterTiers };
}

module.exports = {
  formatElapsedDuration,
  postStaffLogEmbed,
  reviewLeaveRequest,
  processExpiredLeaves,
  getGuildStaffRoster
};
