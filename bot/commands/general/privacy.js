/**
 * Slash Command: /privacy
 * Displays bot privacy policy summary and direct link button to the hosted legal page
 */

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { createRichEmbed } = require('../../utils/embedBuilder');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('privacy')
    .setDescription('View the official Privacy Policy and Discord Developer compliance guarantees'),

  async execute(interaction) {
    const baseUrl = String(
      process.env.BASE_URL ||
      process.env.DASHBOARD_URL ||
      process.env.PUBLIC_URL ||
      (process.env.CALLBACK_URL || '').replace(/\/auth\/discord\/callback\/?$/, '') ||
      ''
    ).trim().replace(/\/+$/, '');
    const privacyUrl = baseUrl ? `${baseUrl}/privacy` : '';

    const embed = createRichEmbed({ title: '🛡️ Privacy Policy & Data Guarantees', color: '#5865F2', description: 'We take data protection and Discord Developer Policy compliance seriously. Here is a summary of how your information is handled:', footer: { text: 'Click the button below to view the full verification-ready policy.' }, fields: [{
          name: '🔒 Zero Data Selling',
          value: 'We **never** sell, license, or monetize your Discord data or messages with data brokers, advertisers, or third parties.',
          inline: false
        },
        {
          name: '🤖 Ephemeral Processing',
          value: 'Interactive command inputs are processed ephemerally in memory and are **never sold or used for external model training**.',
          inline: false
        },
        {
          name: '⚡ Privileged Intents',
          value: 'Message content is scanned in-memory for real-time auto-mod rules and is never permanently stored without administrative authorization.',
          inline: false
        },
        {
          name: '🗑️ User Deletion Rights',
          value: 'You have the right to erase all your stored data anytime by running the `/delete-my-data` slash command.',
          inline: false
        }], module: "General" });

    const components = privacyUrl
      ? [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setLabel('View Full Privacy Policy')
              .setStyle(ButtonStyle.Link)
              .setURL(privacyUrl)
          )
        ]
      : [];

    return interaction.reply({
      embeds: [embed],
      components,
      ephemeral: true
    });
  }
};
