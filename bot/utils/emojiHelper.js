/**
 * Shared Discord Emoji Parsing & Safe Handling Utility (discord.js v14)
 * Supports custom static/animated server emojis (<:name:id>, <a:name:id>)
 * and standard Unicode emojis, gracefully skipping deleted server emojis.
 */

const CUSTOM_EMOJI_REGEX = /^<(a?):([a-zA-Z0-9_~]{1,64}):(\d{15,22})>$/;
const BARE_ID_REGEX = /^\d{15,22}$/;

/**
 * Build a Discord CDN image URL for a custom emoji.
 */
function getEmojiImageUrl(id, animated = false, size = 48) {
  if (!id) return null;
  const ext = animated ? 'gif' : 'png';
  return `https://cdn.discordapp.com/emojis/${String(id)}.${ext}?size=${Number(size) || 48}&quality=lossless`;
}

/**
 * Ensure a guild's emoji cache is populated before checking custom emoji existence.
 * Only fetches from Discord when at least one item contains a custom emoji reference
 * and the guild's emoji cache appears empty.
 */
async function ensureGuildEmojisFetched(guild, items = []) {
  if (!guild || !guild.emojis || typeof guild.emojis.fetch !== 'function') return false;
  const hasCustom = (items || []).some(item => {
    const raw = typeof item === 'string' ? item : item?.emoji;
    return typeof raw === 'string' && CUSTOM_EMOJI_REGEX.test(raw.trim());
  });
  if (!hasCustom) return false;
  if (guild.emojis.cache && guild.emojis.cache.size > 0) return true;
  try {
    await Promise.race([
      guild.emojis.fetch(),
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('Emoji fetch timeout')), 5000);
        if (t.unref) t.unref();
      })
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a Discord emoji input (string or object) against an optional Guild instance.
 *
 * Returns null if empty, malformed, or if it references a custom emoji that has been
 * deleted from the provided guild's emoji cache.
 *
 * Return shape:
 * - Custom emoji:
 *   {
 *     isCustom: true,
 *     id: string,
 *     name: string,
 *     animated: boolean,
 *     unicode: null,
 *     formatted: '<:name:id>' | '<a:name:id>',
 *     url: string,
 *     reactionKey: string, // id
 *     componentEmoji: { id, name, animated }, // REST API / ButtonBuilder compatible
 *     builderEmoji: { id, name, animated }    // discord.js v14 .setEmoji() compatible
 *   }
 * - Standard Unicode emoji:
 *   {
 *     isCustom: false,
 *     id: null,
 *     name: string,
 *     animated: false,
 *     unicode: string,
 *     formatted: string,
 *     url: null,
 *     reactionKey: string, // unicode
 *     componentEmoji: { name: unicode },      // REST API compatible
 *     builderEmoji: string                    // discord.js v14 .setEmoji() compatible
 *   }
 */
function parseDiscordEmoji(input, guild = null) {
  if (!input) return null;

  let rawId = null;
  let rawName = null;
  let rawAnimated = false;
  let rawUnicode = null;

  if (typeof input === 'object' && input !== null) {
    if (input.id && BARE_ID_REGEX.test(String(input.id).trim())) {
      rawId = String(input.id).trim();
      rawName = String(input.name || 'emoji').trim().replace(/[^a-zA-Z0-9_~]/g, '') || 'emoji';
      rawAnimated = Boolean(input.animated);
    } else if (input.name && typeof input.name === 'string') {
      const trimmed = input.name.trim();
      const m = trimmed.match(CUSTOM_EMOJI_REGEX);
      if (m) {
        rawAnimated = m[1] === 'a';
        rawName = m[2];
        rawId = m[3];
      } else if (trimmed && !trimmed.includes('<') && !trimmed.includes('>')) {
        rawUnicode = trimmed;
      } else {
        return null;
      }
    } else {
      return null;
    }
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;

    const customMatch = trimmed.match(CUSTOM_EMOJI_REGEX);
    if (customMatch) {
      rawAnimated = customMatch[1] === 'a';
      rawName = customMatch[2];
      rawId = customMatch[3];
    } else if (BARE_ID_REGEX.test(trimmed)) {
      // Bare emoji snowflake ID: look up in guild cache if available
      const cached = guild?.emojis?.cache?.get(trimmed);
      if (!cached) return null;
      rawId = String(cached.id);
      rawName = String(cached.name || 'emoji');
      rawAnimated = Boolean(cached.animated);
    } else if (trimmed.includes('<') || trimmed.includes('>')) {
      // Reject malformed custom emoji tags so Discord never throws 50035
      return null;
    } else {
      // Standard Unicode emoji string (guard max length to prevent invalid form bodies)
      if (trimmed.length > 32) return null;
      // Reject plain ASCII-only words like "smile" or "test"
      if (/^[a-zA-Z0-9_:\s-]+$/.test(trimmed)) return null;
      rawUnicode = trimmed;
    }
  } else {
    return null;
  }

  if (rawId) {
    // If a live guild with an emoji cache is supplied, verify the emoji still exists
    if (guild && guild.emojis && guild.emojis.cache) {
      const liveEmoji = guild.emojis.cache.get(rawId);
      if (!liveEmoji) {
        // Emoji was deleted or is not accessible from this server — skip gracefully
        return null;
      }
      rawName = String(liveEmoji.name || rawName);
      rawAnimated = Boolean(liveEmoji.animated);
    }

    const formatted = `<${rawAnimated ? 'a' : ''}:${rawName}:${rawId}>`;
    const obj = { id: rawId, name: rawName, animated: rawAnimated };
    return {
      isCustom: true,
      id: rawId,
      name: rawName,
      animated: rawAnimated,
      unicode: null,
      formatted,
      url: getEmojiImageUrl(rawId, rawAnimated, 48),
      reactionKey: rawId,
      componentEmoji: obj,
      builderEmoji: obj
    };
  }

  if (rawUnicode) {
    return {
      isCustom: false,
      id: null,
      name: rawUnicode,
      animated: false,
      unicode: rawUnicode,
      formatted: rawUnicode,
      url: null,
      reactionKey: rawUnicode,
      componentEmoji: { name: rawUnicode },
      builderEmoji: rawUnicode
    };
  }

  return null;
}

/**
 * Normalize an emoji value for database persistence (`<:name:id>`, `<a:name:id>`, or Unicode).
 * Returns undefined if empty or invalid.
 */
function formatEmojiForStorage(input, guild = null) {
  const parsed = parseDiscordEmoji(input, guild);
  return parsed ? parsed.formatted : undefined;
}

/**
 * Return a safe REST API emoji object (`{ id, name, animated }` or `{ name: unicode }`),
 * or undefined when empty/deleted.
 */
function toComponentEmoji(input, guild = null) {
  const parsed = parseDiscordEmoji(input, guild);
  return parsed ? parsed.componentEmoji : undefined;
}

/**
 * Return a safe discord.js v14 `.setEmoji(...)` value (`{ id, name, animated }` or raw Unicode string),
 * or undefined when empty/deleted.
 */
function toBuilderEmoji(input, guild = null) {
  const parsed = parseDiscordEmoji(input, guild);
  return parsed ? parsed.builderEmoji : undefined;
}

/**
 * Match a Discord MessageReaction event against a saved option emoji string.
 * Compares `reaction.emoji.id || reaction.emoji.name` against `parsed.id || parsed.unicode`.
 */
function matchReactionEmoji(reaction, savedEmojiInput) {
  if (!reaction?.emoji || !savedEmojiInput) return false;
  const parsed = parseDiscordEmoji(savedEmojiInput, null);
  if (!parsed) return false;
  const eventKey = reaction.emoji.id ? String(reaction.emoji.id) : String(reaction.emoji.name || '');
  const savedKey = parsed.isCustom ? String(parsed.id) : String(parsed.unicode || '');
  return Boolean(eventKey && savedKey && eventKey === savedKey);
}

module.exports = {
  CUSTOM_EMOJI_REGEX,
  getEmojiImageUrl,
  ensureGuildEmojisFetched,
  parseDiscordEmoji,
  formatEmojiForStorage,
  toComponentEmoji,
  toBuilderEmoji,
  matchReactionEmoji
};
