/**
 * Unified Dual Command: /staff | !staff
 * Essential Staff Management: Roster, Leave of Absence (LOA), Shift Clock-In/Out,
 * and Promote / Demote / Warn actions with audit logging.
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionsBitField
} = require('discord.js');
const { db } = require('../../../shared');
const { parseDuration } = require('../../../shared/utils/helpers');
const {
  formatElapsedDuration,
  postStaffLogEmbed,
  getGuildStaffRoster
} = require('../../utils/staffManager');

module.exports = {
  module: 'staff',
  aliases: ['staffteam'],
  cooldown: 3,
  data: new SlashCommandBuilder()
    .setName('staff')
    .setDescription('Staff roster, leave of absence (LOA), shifts, and staff management')
    .addSubcommand(sub =>
      sub.setName('roster').setDescription('View the current server staff hierarchy and active roster')
    )
    .addSubcommandGroup(group =>
      group
        .setName('leave')
        .setDescription('Staff Leave of Absence (LOA) requests')
        .addSubcommand(sub =>
          sub
            .setName('request')
            .setDescription('Request a Leave of Absence with automatic role assignment on approval')
            .addStringOption(opt =>
              opt.setName('duration').setDescription('Leave duration (e.g. 12h, 3d, 2w)').setRequired(true)
            )
            .addStringOption(opt =>
              opt.setName('reason').setDescription('Reason for leave request').setRequired(true)
            )
        )
    )
    .addSubcommandGroup(group =>
      group
        .setName('shift')
        .setDescription('Staff shift clock-in and clock-out tracker')
        .addSubcommand(sub => sub.setName('start').setDescription('Clock in and start a staff shift'))
        .addSubcommand(sub => sub.setName('end').setDescription('Clock out and log your completed shift'))
    )
    .addSubcommand(sub =>
      sub
        .setName('promote')
        .setDescription('Promote a staff member to the next configured hierarchy tier')
        .addUserOption(opt => opt.setName('user').setDescription('Staff member to promote').setRequired(true))
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for promotion').setRequired(false))
    )
    .addSubcommand(sub =>
      sub
        .setName('demote')
        .setDescription('Demote a staff member one tier down in the configured hierarchy')
        .addUserOption(opt => opt.setName('user').setDescription('Staff member to demote').setRequired(true))
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for demotion').setRequired(false))
    )
    .addSubcommand(sub =>
      sub
        .setName('warn')
        .setDescription('Issue an official staff warning and record it in the audit log')
        .addUserOption(opt => opt.setName('user').setDescription('Staff member to warn').setRequired(true))
        .addStringOption(opt => opt.setName('reason').setDescription('Reason for staff warning').setRequired(true))
    ),

  async execute(ctx) {
    if (!ctx.guild) {
      return ctx.reply({ content: 'This command can only be used inside a server.', ephemeral: true });
    }

    const group = ctx.options.getSubcommandGroup(false);
    const sub = ctx.options.getSubcommand(false) || 'roster';
    const staffCfg = await db.staffConfig.get(ctx.guild.id);

    // 1. /staff roster
    if (!group && sub === 'roster') {
      const { rosterTiers } = await getGuildStaffRoster(ctx.guild);
      const embed = new EmbedBuilder()
        .setTitle(`${ctx.guild.name} — Staff Roster`)
        .setColor('#6366F1')
        .setTimestamp();

      let totalStaff = 0;
      for (const tier of rosterTiers) {
        if (tier.members.length === 0) {
          embed.addFields({
            name: `${tier.name} (0)`,
            value: tier.roleId ? 'No active members in this tier.' : '*Role not mapped in dashboard.*',
            inline: false
          });
          continue;
        }
        totalStaff += tier.members.length;
        const lines = tier.members.slice(0, 15).map(m => {
          const flags = [];
          if (m.onShift) flags.push('Active Shift');
          if (m.onLeave) flags.push('On Leave');
          const statusSuffix = flags.length > 0 ? ` [${flags.join(' | ')}]` : '';
          return `- <@${m.userId}> (\`${m.tag}\`)${statusSuffix}`;
        });
        embed.addFields({
          name: `${tier.name} (${tier.members.length})`,
          value: lines.join('\n'),
          inline: false
        });
      }

      embed.setFooter({ text: `Total Mapped Staff: ${totalStaff}` });
      return ctx.reply({ embeds: [embed] });
    }

    // 2. /staff leave request <duration> <reason>
    if (group === 'leave' && sub === 'request') {
      const durationStr = ctx.isSlash
        ? ctx.interaction.options.getString('duration', true)
        : (ctx.args[2] || '');
      const reason = ctx.isSlash
        ? ctx.interaction.options.getString('reason', true)
        : (ctx.args.slice(3).join(' ').trim() || 'Personal leave');

      const durationMs = parseDuration(durationStr);
      if (!durationStr || !durationMs || durationMs < 60000) {
        return ctx.reply({
          content: 'Please provide a valid duration such as `12h`, `3d`, or `2w` (minimum `1m`).',
          ephemeral: true
        });
      }

      const leave = await db.staffLeaves.create({
        guildId: ctx.guild.id,
        userId: ctx.user.id,
        userTag: ctx.user.tag,
        durationStr,
        durationMs,
        reason,
        status: 'pending'
      });

      await db.staffActions.log({
        guildId: ctx.guild.id,
        actionType: 'LOA_REQUEST',
        actorId: ctx.user.id,
        actorTag: ctx.user.tag,
        targetId: ctx.user.id,
        targetTag: ctx.user.tag,
        details: `Requested ${durationStr} leave: ${reason}`
      });

      // Notify staff log channel with 1-click approve/deny buttons
      if (staffCfg.logChannelId) {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`staff_loa_approve:${leave.id}`)
            .setLabel('Approve Leave')
            .setStyle(ButtonStyle.Success),
          new ButtonBuilder()
            .setCustomId(`staff_loa_deny:${leave.id}`)
            .setLabel('Deny')
            .setStyle(ButtonStyle.Danger)
        );
        await postStaffLogEmbed(ctx.guild, staffCfg, {
          title: 'New Leave of Absence Request',
          color: '#F59E0B',
          description: `<@${ctx.user.id}> (**${ctx.user.tag}**) requested a Leave of Absence.`,
          fields: [
            { name: 'Duration', value: durationStr, inline: true },
            { name: 'Request ID', value: `\`${leave.id}\``, inline: true },
            { name: 'Reason', value: reason, inline: false }
          ],
          components: [row]
        });
      }

      return ctx.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Leave Request Submitted')
            .setColor('#6366F1')
            .setDescription(`Your **${durationStr}** Leave of Absence request (\`${leave.id}\`) is pending manager review.`)
            .addFields({ name: 'Reason', value: reason })
            .setTimestamp()
        ],
        ephemeral: true
      });
    }

    // 3. /staff shift start & /staff shift end
    if (group === 'shift') {
      if (sub === 'start') {
        const res = await db.staffShifts.start(ctx.guild.id, ctx.user.id, ctx.user.tag);
        if (res.alreadyActive) {
          const elapsed = formatElapsedDuration(Date.now() - res.shift.startedAt);
          return ctx.reply({
            content: `You already have an active shift running (${elapsed} elapsed). Run \`/staff shift end\` to clock out.`,
            ephemeral: true
          });
        }

        await db.staffActions.log({
          guildId: ctx.guild.id,
          actionType: 'SHIFT_START',
          actorId: ctx.user.id,
          actorTag: ctx.user.tag,
          targetId: ctx.user.id,
          targetTag: ctx.user.tag,
          details: 'Clocked in to staff shift'
        });

        await postStaffLogEmbed(ctx.guild, staffCfg, {
          title: 'Staff Shift Clocked In',
          color: '#10B981',
          description: `<@${ctx.user.id}> (**${ctx.user.tag}**) started a staff shift.`
        });

        return ctx.reply({
          content: `Shift clocked in at <t:${Math.floor(res.shift.startedAt / 1000)}:T>.`,
          ephemeral: true
        });
      }

      if (sub === 'end') {
        const completed = await db.staffShifts.end(ctx.guild.id, ctx.user.id);
        if (!completed) {
          return ctx.reply({
            content: 'You do not currently have an active shift. Run `/staff shift start` to clock in first.',
            ephemeral: true
          });
        }

        const durationText = formatElapsedDuration(completed.durationMs);
        await db.staffActions.log({
          guildId: ctx.guild.id,
          actionType: 'SHIFT_END',
          actorId: ctx.user.id,
          actorTag: ctx.user.tag,
          targetId: ctx.user.id,
          targetTag: ctx.user.tag,
          details: `Completed shift (${durationText})`
        });

        await postStaffLogEmbed(ctx.guild, staffCfg, {
          title: 'Staff Shift Completed',
          color: '#6366F1',
          description: `<@${ctx.user.id}> (**${ctx.user.tag}**) clocked out after **${durationText}**.`
        });

        return ctx.reply({
          content: `Shift completed. Logged duration: **${durationText}**.`,
          ephemeral: true
        });
      }
    }

    // 4. Manager Actions: promote / demote / warn
    const hasManagerPerm =
      ctx.member?.permissions?.has(PermissionsBitField.Flags.ManageRoles) ||
      ctx.member?.permissions?.has(PermissionsBitField.Flags.Administrator) ||
      ctx.user.id === ctx.guild.ownerId;

    if (!hasManagerPerm) {
      return ctx.reply({
        content: 'You need **Manage Roles** or **Administrator** permissions to run staff management actions.',
        ephemeral: true
      });
    }

    const targetMember = await ctx.getMember('user', ctx.isSlash ? 0 : 1);
    if (!targetMember) {
      return ctx.reply({ content: 'Target member not found in this server.', ephemeral: true });
    }

    const reason = ctx.isSlash
      ? (ctx.interaction.options.getString('reason') || 'No reason provided')
      : (ctx.args.slice(2).join(' ').trim() || 'No reason provided');

    const tiers = (staffCfg.hierarchy || []).slice().sort((a, b) => (a.order || 0) - (b.order || 0));

    if (sub === 'promote' || sub === 'demote') {
      const configuredTiers = tiers.filter(t => t.roleId && ctx.guild.roles.cache.has(t.roleId));
      if (configuredTiers.length === 0) {
        return ctx.reply({
          content: 'No hierarchy Discord roles are mapped yet. Configure Staff Hierarchy roles on the dashboard first.',
          ephemeral: true
        });
      }

      // Find highest tier currently held by target
      let currentIdx = -1;
      for (let i = configuredTiers.length - 1; i >= 0; i--) {
        if (targetMember.roles.cache.has(configuredTiers[i].roleId)) {
          currentIdx = i;
          break;
        }
      }

      const nextIdx = sub === 'promote'
        ? Math.min(configuredTiers.length - 1, currentIdx + 1)
        : Math.max(-1, currentIdx - 1);

      if (sub === 'promote' && currentIdx === configuredTiers.length - 1) {
        return ctx.reply({
          content: `${targetMember.user.tag} is already at the highest configured staff tier (**${configuredTiers[currentIdx].name}**).`,
          ephemeral: true
        });
      }
      if (sub === 'demote' && currentIdx === -1) {
        return ctx.reply({
          content: `${targetMember.user.tag} does not currently hold any mapped staff tier role.`,
          ephemeral: true
        });
      }

      const oldTier = currentIdx >= 0 ? configuredTiers[currentIdx] : null;
      const newTier = nextIdx >= 0 ? configuredTiers[nextIdx] : null;

      if (oldTier) {
        await targetMember.roles.remove(oldTier.roleId, `Staff ${sub} by ${ctx.user.tag}`).catch(() => {});
      }
      if (newTier) {
        await targetMember.roles.add(newTier.roleId, `Staff ${sub} by ${ctx.user.tag}`).catch(() => {});
      }

      const actionType = sub === 'promote' ? 'PROMOTE' : 'DEMOTE';
      const oldName = oldTier ? oldTier.name : 'Member';
      const newName = newTier ? newTier.name : 'Removed from Staff';

      await db.staffActions.log({
        guildId: ctx.guild.id,
        actionType,
        actorId: ctx.user.id,
        actorTag: ctx.user.tag,
        targetId: targetMember.id,
        targetTag: targetMember.user.tag,
        oldRole: oldName,
        newRole: newName,
        details: reason
      });

      await postStaffLogEmbed(ctx.guild, staffCfg, {
        title: sub === 'promote' ? 'Staff Member Promoted' : 'Staff Member Demoted',
        color: sub === 'promote' ? '#10B981' : '#F59E0B',
        description: `<@${targetMember.id}> (**${targetMember.user.tag}**) moved from **${oldName}** to **${newName}**.`,
        fields: [
          { name: 'Executed By', value: `<@${ctx.user.id}>`, inline: true },
          { name: 'Reason', value: reason, inline: false }
        ]
      });

      return ctx.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle(sub === 'promote' ? 'Staff Promotion Recorded' : 'Staff Demotion Recorded')
            .setColor(sub === 'promote' ? '#10B981' : '#F59E0B')
            .setDescription(`<@${targetMember.id}> updated: **${oldName}** -> **${newName}**\nReason: ${reason}`)
            .setTimestamp()
        ]
      });
    }

    if (sub === 'warn') {
      await db.infractions.add({
        guildId: ctx.guild.id,
        userId: targetMember.id,
        moderatorId: ctx.user.id,
        type: 'staff_warn',
        reason: `[Staff Warning] ${reason}`
      });

      await db.staffActions.log({
        guildId: ctx.guild.id,
        actionType: 'WARN',
        actorId: ctx.user.id,
        actorTag: ctx.user.tag,
        targetId: targetMember.id,
        targetTag: targetMember.user.tag,
        details: reason
      });

      // Notify staff member silently ignoring 50007
      await targetMember.send({
        embeds: [
          new EmbedBuilder()
            .setTitle(`Staff Warning — ${ctx.guild.name}`)
            .setColor('#EF4444')
            .setDescription(`You have received an official staff warning.\n\n**Reason:** ${reason}\n**Issued By:** ${ctx.user.tag}`)
            .setTimestamp()
        ]
      }).catch(() => {});

      await postStaffLogEmbed(ctx.guild, staffCfg, {
        title: 'Official Staff Warning Issued',
        color: '#EF4444',
        description: `<@${targetMember.id}> (**${targetMember.user.tag}**) received a staff warning.`,
        fields: [
          { name: 'Issued By', value: `<@${ctx.user.id}>`, inline: true },
          { name: 'Reason', value: reason, inline: false }
        ]
      });

      return ctx.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle('Staff Warning Logged')
            .setColor('#EF4444')
            .setDescription(`Warned <@${targetMember.id}> for: **${reason}**`)
            .setTimestamp()
        ]
      });
    }
  }
};
