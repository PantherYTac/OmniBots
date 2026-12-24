/**
 * Unified Dual Command: /stafflist | !stafflist
 * Displays the structured staff roster ordered cleanly from highest rank (#1) to lowest.
 */

const { SlashCommandBuilder } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');
const { getGuildStaffRoster } = require('../../utils/staffManager');

module.exports = {
  module: 'staff',
  aliases: ['staffroster', 'slist'],
  cooldown: 5,
  data: new SlashCommandBuilder()
    .setName('stafflist')
    .setDescription('Display the server staff roster ordered from highest rank (#1) to lowest'),

  async execute(ctx) {
    if (!ctx.guild) {
      return ctx.reply({ content: 'This command can only be used inside a server.', ephemeral: true });
    }

    const { config, rosterTiers, baseStaffMembers } = await getGuildStaffRoster(ctx.guild);
    const embed = createRichEmbed({ title: `${ctx.guild.name} — Staff Roster`, color: '#6366F1', module: "Staff" });

    let totalStaff = 0;
    for (const tier of rosterTiers) {
      if (tier.members.length === 0) {
        embed.addFields({
          name: `#${tier.hierarchyLevel} ${tier.name} (0)`,
          value: tier.roleId ? 'No active members in this rank.' : '*Role not mapped in dashboard.*',
          inline: false
        });
        continue;
      }

      totalStaff += tier.members.length;
      const lines = tier.members.slice(0, 15).map(m => {
        const flags = [];
        if (m.onShift) flags.push('On Shift');
        if (m.onLeave) flags.push('On Leave');
        const suffix = flags.length > 0 ? ` [${flags.join(' | ')}]` : '';
        return `- <@${m.userId}> (\`${m.tag}\`)${suffix}`;
      });
      embed.addFields({
        name: `#${tier.hierarchyLevel} ${tier.name} (${tier.members.length})`,
        value: lines.join('\n'),
        inline: false
      });
    }

    if (baseStaffMembers.length > 0 && config.staffRoleId) {
      totalStaff += baseStaffMembers.length;
      const lines = baseStaffMembers.slice(0, 15).map(m => `- <@${m.userId}> (\`${m.tag}\`)`);
      embed.addFields({
        name: `Base Staff Role (${baseStaffMembers.length})`,
        value: lines.join('\n'),
        inline: false
      });
    }

    const existingFooter = embed.toJSON().footer || {};
    embed.setFooter({
      text: `Total Mapped Staff: ${totalStaff} • Ranked Highest (#1) to Lowest`,
      ...(existingFooter.icon_url ? { iconURL: existingFooter.icon_url } : {})
    });
    return ctx.reply({ embeds: [embed] });
  }
};