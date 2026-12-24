/**
 * AutoRole Module (guild_autoroles)
 * Assigns configured roles automatically when humans or bots join,
 * with ManageRoles & hierarchy safety checks, optional delayed assignment,
 * and optional autorole_assign audit log emission.
 */

const { PermissionsBitField } = require('discord.js');
const { db } = require('../shared');
const logger = require('../shared/utils/logger');
const { dispatchLogEvent } = require('./eventLogger');

const VALID_TARGET_TYPES = ['humans', 'bots', 'all'];
const MAX_DELAY_SECONDS = 3600;

function normalizeTargetType(input) {
  const v = String(input || 'humans').trim().toLowerCase();
  return VALID_TARGET_TYPES.includes(v) ? v : 'humans';
}

function normalizeDelaySeconds(input) {
  const n = parseInt(input, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, MAX_DELAY_SECONDS);
}

function matchesTargetType(isBot, targetType) {
  const t = normalizeTargetType(targetType);
  if (t === 'all') return true;
  if (t === 'bots') return Boolean(isBot);
  return !isBot;
}

/**
 * Verify bot permissions and role hierarchy before assigning a role
 */
function checkRoleAssignability(guild, role) {
  if (!guild || !role) {
    return { assignable: false, reason: 'Role not found in server.' };
  }
  if (role.id === guild.id) {
    return { assignable: false, reason: 'Cannot assign @everyone.' };
  }
  if (role.managed) {
    return { assignable: false, reason: 'Role is managed by an integration or bot.' };
  }

  const me = guild.members?.me;
  if (!me) {
    return { assignable: false, reason: 'Bot member context unavailable.' };
  }
  if (me.permissions && typeof me.permissions.has === 'function') {
    if (!me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
      return { assignable: false, reason: 'Bot is missing Manage Roles permission.' };
    }
  }
  const highestPos = me.roles?.highest?.position;
  if (typeof highestPos === 'number' && typeof role.position === 'number' && role.position >= highestPos) {
    return { assignable: false, reason: 'Role is positioned at or above the bot highest role.' };
  }

  return { assignable: true, reason: null };
}

async function assignSingleAutoRole({ guild, memberId, roleId, targetType, delaySeconds, emitLog = true }) {
  try {
    const member = await guild.members.fetch(memberId).catch(() => null);
    if (!member) {
      logger.info(`Skipped delayed autorole ${roleId}: member ${memberId} left ${guild.name}.`, 'AUTOROLE');
      return { assigned: false, reason: 'member_left' };
    }

    const role = guild.roles.cache.get(roleId) ||
      (typeof guild.roles.fetch === 'function' ? await guild.roles.fetch(roleId).catch(() => null) : null);

    const check = checkRoleAssignability(guild, role);
    if (!check.assignable) {
      logger.warn(`Cannot assign autorole ${role?.name || roleId} in ${guild.name}: ${check.reason}`, 'AUTOROLE');
      return { assigned: false, reason: check.reason };
    }

    if (member.roles?.cache?.has(role.id)) {
      return { assigned: false, reason: 'already_has_role' };
    }

    await member.roles.add(role, 'AutoRole on join');
    logger.success(`Assigned autorole @${role.name} to ${member.user?.tag || member.id} in ${guild.name}`, 'AUTOROLE');

    if (emitLog) {
      await dispatchLogEvent({
        guild,
        eventKey: 'autorole_assign',
        title: 'AutoRole Assigned',
        author: member.user ? { name: member.user.tag, iconURL: member.user.displayAvatarURL?.() } : null,
        description: `Automatically assigned ${role} (\`${role.id}\`) to ${member}.`,
        fields: [
          { name: 'Member', value: `${member} (\`${member.id}\`)`, inline: true },
          { name: 'Role', value: `${role} (\`${role.id}\`)`, inline: true },
          { name: 'Target Rule', value: normalizeTargetType(targetType), inline: true },
          ...(delaySeconds > 0 ? [{ name: 'Join Delay', value: `${delaySeconds}s`, inline: true }] : [])
        ],
        footer: `User ID: ${member.id} • Role ID: ${role.id}`,
        member,
        auditSummary: `AutoRole @${role.name} assigned to ${member.user?.tag || member.id}`,
        auditMeta: { userId: member.id, roleId: role.id, delaySeconds }
      }).catch(() => {});
    }

    return { assigned: true, roleId: role.id, roleName: role.name };
  } catch (err) {
    logger.error(`Failed assigning autorole ${roleId} to ${memberId} in ${guild.id}`, err, 'AUTOROLE');
    return { assigned: false, reason: err.message };
  }
}

/**
 * Process all active guild_autoroles rules on guildMemberAdd
 * Returns a Set of handled role IDs so legacy autoroles never double-assign.
 */
async function applyAutoRolesForMember(member, { scheduleDelayFn = null } = {}) {
  const handledRoleIds = new Set();
  if (!member?.guild || !member?.user) return handledRoleIds;

  let rules = [];
  try {
    rules = await db.autoroles.listActive(member.guild.id);
  } catch (err) {
    logger.warn(`Failed loading autorole rules for guild ${member.guild.id}: ${err.message}`, 'AUTOROLE');
    return handledRoleIds;
  }

  const isBot = Boolean(member.user.bot);
  const scheduler = typeof scheduleDelayFn === 'function'
    ? scheduleDelayFn
    : (fn, ms) => {
        const t = setTimeout(fn, ms);
        if (typeof t.unref === 'function') t.unref();
        return t;
      };

  for (const rule of rules) {
    if (!rule.enabled || !rule.roleId) continue;
    if (!matchesTargetType(isBot, rule.targetType)) continue;
    handledRoleIds.add(String(rule.roleId));

    const delay = normalizeDelaySeconds(rule.delaySeconds);
    if (delay > 0) {
      scheduler(() => {
        assignSingleAutoRole({
          guild: member.guild,
          memberId: member.id,
          roleId: rule.roleId,
          targetType: rule.targetType,
          delaySeconds: delay
        });
      }, delay * 1000);
    } else {
      await assignSingleAutoRole({
        guild: member.guild,
        memberId: member.id,
        roleId: rule.roleId,
        targetType: rule.targetType,
        delaySeconds: 0
      });
    }
  }

  return handledRoleIds;
}

module.exports = {
  VALID_TARGET_TYPES,
  MAX_DELAY_SECONDS,
  normalizeTargetType,
  normalizeDelaySeconds,
  matchesTargetType,
  checkRoleAssignability,
  assignSingleAutoRole,
  applyAutoRolesForMember
};
