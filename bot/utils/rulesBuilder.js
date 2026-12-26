/**
 * Server Rules Embed Builder & Discord Limit Guard
 * Routes every outgoing embed through createRichEmbed() with zero bot branding.
 * Safely enforces Discord's 25-field, 4096-desc, and 6000-total-character limits
 * by splitting overflow rules into additional embeds inside the same message.
 */

const { createRichEmbed } = require('./embedBuilder');

const MAX_FIELDS_PER_EMBED = 25;
const MAX_DESC_CHARS = 3900;
const MAX_EMBED_TOTAL_CHARS = 5800;
const MAX_EMBEDS_PER_MESSAGE = 10;

function resolveServerVars(str, guildName) {
  return String(str || '').replace(/\{server\}/gi, guildName || 'Server');
}

/**
 * Build an array of Discord EmbedBuilder instances for the active server rules.
 */
function buildRulesEmbeds({ config = {}, items = [], guild = null, client = null, guildSettings = null, isPremium = false }) {
  const serverName = guild?.name || 'Server';
  const serverIcon = (guild && typeof guild.iconURL === 'function')
    ? guild.iconURL({ extension: 'png', size: 256 }) || ''
    : '';

  const enabledRules = (Array.isArray(items) ? items : [])
    .filter(r => r && r.enabled !== false)
    .sort((a, b) => (a.position || 0) - (b.position || 0));

  const title = resolveServerVars(config.title || '{server} — Server Rules', serverName).slice(0, 256);
  const introDesc = resolveServerVars(config.description || '', serverName).slice(0, 2000);
  const color = /^#[0-9A-Fa-f]{6}$/.test(String(config.color || '')) ? String(config.color).toUpperCase() : '#6366F1';
  const thumbnailUrl = String(config.thumbnailUrl || '').trim() || serverIcon || '';
  const bannerUrl = String(config.bannerUrl || '').trim();
  const rawFooter = config.footerText !== undefined && config.footerText !== '' ? config.footerText : '{server}';
  const footerText = resolveServerVars(rawFooter, serverName).slice(0, 256);
  const footerIconUrl = String(config.footerIconUrl || '').trim() || serverIcon || '';
  const showTimestamp = config.showTimestamp !== false;
  const layoutMode = config.layoutMode === 'description' ? 'description' : 'fields';

  const embedSpecs = [];

  if (layoutMode === 'description') {
    const chunks = [];
    let current = introDesc ? `${introDesc}\n` : '';
    for (let i = 0; i < enabledRules.length; i++) {
      const rule = enabledRules[i];
      const entry = `\n**${i + 1}. ${String(rule.title || 'Rule').slice(0, 256)}**\n${String(rule.description || '').slice(0, 1024)}\n`;
      if (current.length > 0 && current.length + entry.length > MAX_DESC_CHARS) {
        chunks.push(current.trim());
        current = entry.trimStart();
      } else {
        current += entry;
      }
    }
    if (current.trim() || chunks.length === 0) {
      chunks.push(current.trim() || 'No rules are currently enabled.');
    }
    for (let i = 0; i < Math.min(chunks.length, MAX_EMBEDS_PER_MESSAGE); i++) {
      embedSpecs.push({
        isFirst: i === 0,
        isLast: i === Math.min(chunks.length, MAX_EMBEDS_PER_MESSAGE) - 1,
        title: i === 0 ? title : `${title} (cont.)`.slice(0, 256),
        description: chunks[i],
        fields: []
      });
    }
  } else {
    // Fields layout mode: enforce 25 fields AND 5800 total chars per embed
    const groups = [];
    let currentFields = [];
    let currentChars = title.length + introDesc.length + footerText.length;

    for (let i = 0; i < enabledRules.length; i++) {
      const rule = enabledRules[i];
      const fname = `${i + 1}. ${String(rule.title || 'Rule')}`.slice(0, 256);
      const fval = (String(rule.description || '').trim() || '—').slice(0, 1024);
      const fchars = fname.length + fval.length;

      if (
        currentFields.length > 0 &&
        (currentFields.length >= MAX_FIELDS_PER_EMBED || currentChars + fchars > MAX_EMBED_TOTAL_CHARS)
      ) {
        groups.push(currentFields);
        currentFields = [{ name: fname, value: fval, inline: false }];
        currentChars = title.length + footerText.length + fchars;
      } else {
        currentFields.push({ name: fname, value: fval, inline: false });
        currentChars += fchars;
      }
    }
    if (currentFields.length > 0 || groups.length === 0) {
      groups.push(currentFields);
    }

    const capped = groups.slice(0, MAX_EMBEDS_PER_MESSAGE);
    for (let i = 0; i < capped.length; i++) {
      embedSpecs.push({
        isFirst: i === 0,
        isLast: i === capped.length - 1,
        title: i === 0 ? title : `${title} (cont.)`.slice(0, 256),
        description: i === 0 ? (introDesc || (capped[i].length === 0 ? 'No rules are currently enabled.' : '')) : '',
        fields: capped[i]
      });
    }
  }

  return embedSpecs.map(spec => {
    const opts = {
      guild,
      client,
      guildSettings,
      isPremium,
      color,
      title: spec.title,
      description: spec.description || undefined,
      fields: spec.fields,
      author: spec.isFirst ? { name: serverName, iconURL: serverIcon || undefined } : undefined,
      thumbnail: spec.isFirst ? (thumbnailUrl || undefined) : '',
      image: spec.isLast ? (bannerUrl || '') : '',
      footer: spec.isLast ? { text: footerText || serverName, iconURL: footerIconUrl || undefined } : { text: '' },
      timestamp: spec.isLast ? showTimestamp : false
    };
    const embed = createRichEmbed(opts);
    // Keep strictly the rule fields (avoid auto-appended Server/Module metadata fields)
    embed.setFields(spec.fields);
    // Respect explicit empty image/thumbnail/footer suppression cleanly
    if (!spec.isLast) {
      embed.setImage(null);
      embed.setFooter(null);
    } else if (!bannerUrl) {
      embed.setImage(null);
    }
    if (!spec.isFirst) {
      embed.setThumbnail(null);
    }
    return embed;
  });
}

module.exports = {
  MAX_FIELDS_PER_EMBED,
  MAX_DESC_CHARS,
  MAX_EMBED_TOTAL_CHARS,
  buildRulesEmbeds,
  resolveServerVars
};
