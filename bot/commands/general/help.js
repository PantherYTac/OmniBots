/**
 * General Command: /help
 */

const { SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('View comprehensive list of commands and system modules'),

  async execute(interaction) {
    const embed = createRichEmbed({ title: '⚡ All-in-One Discord System Commands', description: 'Explore all available commands by selecting a category from the dropdown menu below, or visit the Web Dashboard for visual server controls!', color: '#5865F2', footer: { text: 'All settings fully manageable via the Web Dashboard' }, fields: [{ name: '🛡️ Moderation', value: '`/ban`, `/kick`, `/timeout`, `/warn`, `/purge`, `/slowmode`, `/lock`', inline: false },
        { name: '⭐ Leveling & XP', value: '`/rank`, `/leaderboard` (Text & Voice XP tracking)', inline: false },
        { name: '💰 Economy & Games', value: '`/balance`, `/daily`, `/work`, `/pay`, `/shop`, `/coinflip`, `/slots`, `/blackjack`', inline: false },
        { name: '🎫 Support & Tickets', value: '`/ticket-panel` (Multi-category tickets with HTML exports)', inline: false },
        { name: '🎉 Community & Utility', value: '`/suggest`, `/giveaway`, `/poll`, `/remindme`, `/set-birthday`', inline: false }], module: "General" });

    return interaction.reply({ embeds: [embed] });
  }
};
