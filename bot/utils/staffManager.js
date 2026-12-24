/**
 * Essential Staff Management Engine
 * Handles Staff Hierarchy, Roster resolution, Leave of Absence (LOA) role automation,
 * Shift Clock-In/Out, and Promote/Demote/Warn auditing.
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('./embedBuilder');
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

    const embed = createRichEmbed({ title: title, description: description, color: color, module: "Staff" });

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
 * Check whether a guild member holds staff eligibility (Admin/ManageRoles, Base Staff Role, or Hierarchy Tier Role)
 */
function hasStaffEligibility(member, staffCfg = null, hierarchyTiers = []) {
  if (!member) return false;
  if (member.guild && member.id === member.guild.ownerId) return true;
  if (member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) return true;
  if (member.permissions?.has?.(PermissionsBitField.Flags.ManageRoles)) return true;
  const rolesCache = member.roles?.cache;
  if (!rolesCache) return false;
  if (staffCfg?.staffRoleId && rolesCache.has(staffCfg.staffRoleId)) return true;
  return (hierarchyTiers || []).some(t => t.roleId && rolesCache.has(t.roleId));
}

/**
 * Build live Staff Roster grouped by configured hierarchy tiers (Level 1 = Highest -> Lowest)
 */
async function getGuildStaffRoster(guild) {
  const staffCfg = await db.staffConfig.get(guild.id);
  const hierList = await db.staffHierarchy.list(guild.id);
  const leaves = await db.staffLeaves.list(guild.id);
  const shifts = await db.staffShifts.list(guild.id, 200);
  const now = Date.now();

  const activeLeaveUserIds = new Set(
    leaves.filter(l => l.status === 'approved' && l.expiresAt > now).map(l => l.userId)
  );
  const activeShiftUserIds = new Set(
    shifts.filter(s => s.status === 'active').map(s => s.userId)
  );

  const shiftMsMap = new Map();
  for (const s of shifts) {
    if (s.status === 'completed' && s.durationMs) {
      shiftMsMap.set(s.userId, (shiftMsMap.get(s.userId) || 0) + s.durationMs);
    }
  }

  // Strictly order Highest (#1) -> Lowest (N)
  const tiers = (hierList.length > 0 ? hierList : (staffCfg.hierarchy || []).map((t, i) => ({
    id: t.id || `tier_${i + 1}`,
    rankTitle: t.name || t.rankTitle || `Tier ${i + 1}`,
    roleId: t.roleId || '',
    hierarchyLevel: Number(t.hierarchyLevel || t.order || (i + 1))
  }))).slice().sort((a, b) => (a.hierarchyLevel || 1) - (b.hierarchyLevel || 1));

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
      id: tier.id,
      name: tier.rankTitle,
      rankTitle: tier.rankTitle,
      hierarchyLevel: tier.hierarchyLevel,
      roleId: tier.roleId,
      members
    });
  }

  // Include Base Staff Role members not assigned to a specific tier
  const baseStaffMembers = [];
  if (staffCfg.staffRoleId && guild?.roles?.cache?.has(staffCfg.staffRoleId)) {
    const baseRole = guild.roles.cache.get(staffCfg.staffRoleId);
    for (const m of baseRole.members.values()) {
      if (m.user.bot || seenMembers.has(m.id)) continue;
      seenMembers.add(m.id);
      baseStaffMembers.push({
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

  return { config: staffCfg, rosterTiers, baseStaffMembers };
}

/**
 * Promote or Demote a member in guild_staff_hierarchy (Level 1 = highest, N = lowest)
 * Safely checks the bot's highest role position before modifying Discord roles.
 */
async function changeStaffHierarchyRank({ guild, actorUser, targetMember, direction = 'promote', reason = 'No reason provided' }) {
  const staffCfg = await db.staffConfig.get(guild.id);
  const hierList = await db.staffHierarchy.list(guild.id);
  const tiers = hierList.slice().sort((a, b) => a.hierarchyLevel - b.hierarchyLevel);
  const configuredTiers = tiers.filter(t => t.roleId && guild.roles.cache.has(t.roleId));

  if (configuredTiers.length === 0) {
    return {
      ok: false,
      error: 'No hierarchy Discord roles are mapped yet. Configure Staff Hierarchy roles on the dashboard first.'
    };
  }

  // Index 0 = Level 1 (Highest rank); larger index = lower rank
  let currentIdx = -1;
  for (let i = 0; i < configuredTiers.length; i++) {
    if (targetMember.roles.cache.has(configuredTiers[i].roleId)) {
      currentIdx = i;
      break;
    }
  }

  if (direction === 'promote') {
    if (currentIdx === 0) {
      return {
        ok: false,
        error: `${targetMember.user.tag} is already at the highest configured staff tier (**#${configuredTiers[0].hierarchyLevel} ${configuredTiers[0].rankTitle}**).`
      };
    }
  } else if (currentIdx === -1) {
    return {
      ok: false,
      error: `${targetMember.user.tag} does not currently hold any mapped staff tier role.`
    };
  }

  const nextIdx = direction === 'promote'
    ? (currentIdx === -1 ? configuredTiers.length - 1 : currentIdx - 1)
    : (currentIdx + 1 >= configuredTiers.length ? -1 : currentIdx + 1);

  const oldTier = currentIdx >= 0 ? configuredTiers[currentIdx] : null;
  const newTier = nextIdx >= 0 ? configuredTiers[nextIdx] : null;

  // Enforce bot role position safety check
  const botMember = guild.members.me || (guild.client?.user ? await guild.members.fetch(guild.client.user.id).catch(() => null) : null);
  const botTopPos = botMember?.roles?.highest?.position ?? Number.MAX_SAFE_INTEGER;

  for (const t of [oldTier, newTier]) {
    if (!t) continue;
    const roleObj = guild.roles.cache.get(t.roleId);
    if (roleObj && roleObj.position >= botTopPos) {
      return {
        ok: false,
        error: `Cannot update role **@${roleObj.name}** because it is at or above my highest role position. Move my bot role higher in Server Settings > Roles.`
      };
    }
  }

  if (oldTier) {
    await targetMember.roles.remove(oldTier.roleId, `Staff ${direction} by ${actorUser.tag}`).catch(() => {});
  }
  if (newTier) {
    await targetMember.roles.add(newTier.roleId, `Staff ${direction} by ${actorUser.tag}`).catch(() => {});
  }
  // Ensure Base Staff Role is granted on promotion if configured and below bot role
  if (direction === 'promote' && newTier && staffCfg.staffRoleId && guild.roles.cache.has(staffCfg.staffRoleId)) {
    const baseRole = guild.roles.cache.get(staffCfg.staffRoleId);
    if (baseRole && baseRole.position < botTopPos && !targetMember.roles.cache.has(baseRole.id)) {
      await targetMember.roles.add(baseRole.id, `Base staff role granted on promotion`).catch(() => {});
    }
  }

  const oldName = oldTier ? `#${oldTier.hierarchyLevel} ${oldTier.rankTitle}` : 'Member';
  const newName = newTier ? `#${newTier.hierarchyLevel} ${newTier.rankTitle}` : 'Removed from Staff';
  const actionType = direction === 'promote' ? 'PROMOTE' : 'DEMOTE';

  await db.staffActions.log({
    guildId: guild.id,
    actionType,
    actorId: actorUser.id,
    actorTag: actorUser.tag,
    targetId: targetMember.id,
    targetTag: targetMember.user.tag,
    oldRole: oldName,
    newRole: newName,
    details: reason
  });

  await postStaffLogEmbed(guild, staffCfg, {
    title: direction === 'promote' ? 'Staff Member Promoted' : 'Staff Member Demoted',
    color: direction === 'promote' ? '#10B981' : '#F59E0B',
    description: `<@${targetMember.id}> (**${targetMember.user.tag}**) moved from **${oldName}** to **${newName}**.`,
    fields: [
      { name: 'Executed By', value: `<@${actorUser.id}>`, inline: true },
      { name: 'Reason', value: reason, inline: false }
    ]
  });

  return { ok: true, oldName, newName, oldTier, newTier };
}

module.exports = {
  formatElapsedDuration,
  hasStaffEligibility,
  postStaffLogEmbed,
  reviewLeaveRequest,
  processExpiredLeaves,
  getGuildStaffRoster,
  changeStaffHierarchyRank
};
