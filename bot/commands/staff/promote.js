/**
 * Unified Dual Command: /promote | !promote
 * Moves a member one tier higher toward rank #1 in guild_staff_hierarchy safely.
 */

const { SlashCommandBuilder, PermissionsBitField } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { changeStaffHierarchyRank } = require('../../utils/staffManager');

module.exports = {
  module: 'staff',
  aliases: ['staffpromote'],
  cooldown: 3,
  data: new SlashCommandBuilder()
    .setName('promote')
    .setDescription('Promote a member up one tier in the configured staff hierarchy')
    .addUserOption(opt => opt.setName('user').setDescription('Member to promote').setRequired(true))
    .addStringOption(opt => opt.setName('reason').setDescription('Reason for promotion').setRequired(false)),

  async execute(ctx) {
    if (!ctx.guild) {
      return ctx.reply({ content: 'This command can only be used inside a server.', ephemeral: true });
    }

    const hasPerm =
      ctx.member?.permissions?.has(PermissionsBitField.Flags.ManageRoles) ||
      ctx.member?.permissions?.has(PermissionsBitField.Flags.Administrator) ||
      ctx.user.id === ctx.guild.ownerId;

    if (!hasPerm) {
      return ctx.reply({
        content: 'You need **Manage Roles** or **Administrator** permissions to promote staff.',
        ephemeral: true
      });
    }

    const targetMember = await ctx.getMember('user', 0);
    if (!targetMember) {
      return ctx.reply({ content: 'Target member not found in this server.', ephemeral: true });
    }

    const reason = ctx.isSlash
      ? (ctx.interaction.options.getString('reason') || 'No reason provided')
      : (ctx.args.slice(1).join(' ').trim() || 'No reason provided');

    const res = await changeStaffHierarchyRank({
      guild: ctx.guild,
      actorUser: ctx.user,
      targetMember,
      direction: 'promote',
      reason
    });

    if (!res.ok) {
      return ctx.reply({ content: res.error, ephemeral: true });
    }

    return ctx.reply({
      embeds: [
        createRichEmbed({ title: 'Staff Member Promoted', color: '#10B981', description: `<@${targetMember.id}> updated: **${res.oldName}** -> **${res.newName}**\nReason: ${reason}`, module: "Staff" })
      ]
    });
  }
};