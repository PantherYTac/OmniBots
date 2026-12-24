/**
 * OmniBots - Multi-Platform Social Post & Live Stream Notifications
 * Supports YouTube (zero-API XML feeds), Twitch (Helix API + public GQL fallback),
 * Kick (API v2), and Custom RSS/Atom feeds with 8s request timeouts and anti-spam seeding.
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, REST, Routes } = require('discord.js');
const { db } = require('../shared');
const { decrypt } = require('../shared/config');
const logger = require('../shared/utils/logger');

const PLATFORM_META = {
  youtube: {
    name: 'YouTube',
    color: '#FF0000',
    ctaLabel: 'Watch Now'
  },
  twitch: {
    name: 'Twitch',
    color: '#9146FF',
    ctaLabel: 'Watch Now'
  },
  kick: {
    name: 'Kick',
    color: '#53FC18',
    ctaLabel: 'Watch Now'
  },
  rss: {
    name: 'RSS Feed',
    color: '#F59E0B',
    ctaLabel: 'Watch Now'
  }
};

const FREE_ALERT_LIMIT = 3;
const DEFAULT_POLL_INTERVAL_MS = 180000; // 3 minutes
const FETCH_TIMEOUT_MS = 8000;

let pollTimer = null;
let isPolling = false;
let twitchAppTokenCache = {
  token: null,
  expiresAt: 0
};

/**
 * Decode basic HTML / XML entities and strip CDATA wrappers
 */
function decodeXmlText(raw) {
  if (!raw) return '';
  let text = String(raw).trim();
  const cdataMatch = text.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i);
  if (cdataMatch) text = cdataMatch[1];
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) ? String.fromCharCode(n) : _;
    })
    .trim();
}

function extractTagContent(xmlBlock, tagName) {
  if (!xmlBlock) return '';
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
  const m = xmlBlock.match(re);
  return m ? decodeXmlText(m[1]) : '';
}

function extractTagAttr(xmlBlock, tagName, attrName) {
  if (!xmlBlock) return '';
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<${escapedTag}[^>]*\\b${escapedAttr}=["']([^"']+)["'][^>]*>`, 'i');
  const m = xmlBlock.match(re);
  return m ? decodeXmlText(m[1]) : '';
}

/**
 * Bounded 8-second HTTP fetch wrapper so stalled third-party APIs never hang requests
 */
async function fetchWithTimeout(url, options = {}) {
  const signal = options.signal || AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return fetch(url, {
    ...options,
    signal,
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; OmniBots/1.0; +https://github.com)',
      ...(options.headers || {})
    }
  });
}

function normalizeYouTubeInput(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^UC[a-zA-Z0-9_-]{20,}$/.test(val)) return val;
  const chMatch = val.match(/youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,})/i);
  if (chMatch) return chMatch[1];
  return val;
}

function normalizeHandleSlug(raw, domainPattern) {
  let val = String(raw || '').trim();
  if (!val) return '';
  const urlMatch = val.match(domainPattern);
  if (urlMatch && urlMatch[1]) {
    val = urlMatch[1];
  }
  return val.replace(/^@+/, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Resolve any YouTube channel URL / @handle / UC... ID into canonical UC Channel ID + metadata
 */
async function resolveYouTubeChannel(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) throw new Error('YouTube handle or channel URL is required');

  const direct = normalizeYouTubeInput(raw);
  if (/^UC[a-zA-Z0-9_-]{20,}$/.test(direct)) {
    return { channelId: direct, creatorName: '', avatarUrl: '' };
  }

  let targetUrl = raw;
  if (!/^https?:\/\//i.test(targetUrl)) {
    const cleaned = targetUrl.startsWith('@') ? targetUrl : `@${targetUrl}`;
    targetUrl = `https://www.youtube.com/${cleaned}`;
  }

  const res = await fetchWithTimeout(targetUrl, {
    headers: { Accept: 'text/html,application/xhtml+xml' }
  });
  if (!res.ok) {
    throw new Error(`YouTube lookup returned HTTP ${res.status}`);
  }
  const html = await res.text();

  const patterns = [
    /<link\s+rel=["']canonical["']\s+href=["']https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{20,})["']/i,
    /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
    /"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/,
    /<meta\s+itemprop=["']identifier["']\s+content=["'](UC[a-zA-Z0-9_-]{20,})["']/i
  ];

  let channelId = '';
  for (const p of patterns) {
    const m = html.match(p);
    if (m && m[1]) {
      channelId = m[1];
      break;
    }
  }

  if (!channelId) {
    throw new Error('Could not resolve a YouTube Channel ID (UC...) from that URL or handle');
  }

  const titleMatch = html.match(/<meta\s+(?:property|name)=["']og:title["']\s+content=["']([^"']+)["']/i);
  const imgMatch = html.match(/<meta\s+(?:property|name)=["']og:image["']\s+content=["']([^"']+)["']/i);

  return {
    channelId,
    creatorName: titleMatch ? decodeXmlText(titleMatch[1]) : '',
    avatarUrl: imgMatch ? decodeXmlText(imgMatch[1]) : ''
  };
}

/**
 * Parse YouTube public Atom XML feed (zero API key required)
 */
function parseYouTubeFeedXml(xmlText) {
  if (!xmlText || typeof xmlText !== 'string') return null;
  const feedTitleMatch = xmlText.match(/<feed[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i);
  const channelName = feedTitleMatch ? decodeXmlText(feedTitleMatch[1]) : '';
  const entryMatch = xmlText.match(/<entry>([\s\S]*?)<\/entry>/i);
  if (!entryMatch) {
    return { creatorName: channelName, item: null };
  }
  const entry = entryMatch[1];
  const videoId = extractTagContent(entry, 'yt:videoId');
  const entryId = extractTagContent(entry, 'id') || videoId;
  const title = extractTagContent(entry, 'title') || 'New YouTube Upload';
  const author = extractTagContent(entry, 'name') || channelName || 'YouTube Creator';
  const linkHref = extractTagAttr(entry, 'link', 'href') || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : '');
  const publishedAt = extractTagContent(entry, 'published') || extractTagContent(entry, 'updated') || new Date().toISOString();
  const xmlThumb = extractTagAttr(entry, 'media:thumbnail', 'url');
  const thumbnailUrl = videoId
    ? `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`
    : (xmlThumb || '');
  const summary = extractTagContent(entry, 'media:description') || '';

  return {
    creatorName: author,
    item: {
      itemId: videoId || entryId,
      title,
      url: linkHref,
      author,
      thumbnailUrl,
      avatarUrl: '',
      category: 'Video Upload',
      isLive: false,
      summary: summary.slice(0, 240),
      publishedAt
    }
  };
}

/**
 * Parse RSS 2.0 or Atom XML feed
 */
function parseRssOrAtomXml(xmlText, feedUrl = '') {
  if (!xmlText || typeof xmlText !== 'string') return null;

  // Atom <entry>
  if (/<feed[\s>]/i.test(xmlText) && /<entry[\s>]/i.test(xmlText)) {
    const channelTitle = extractTagContent(xmlText.split(/<entry[\s>]/i)[0], 'title') || 'RSS Feed';
    const entryMatch = xmlText.match(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i);
    if (!entryMatch) return { creatorName: channelTitle, item: null };
    const block = entryMatch[1];
    const id = extractTagContent(block, 'id') || extractTagAttr(block, 'link', 'href') || extractTagContent(block, 'title');
    const title = extractTagContent(block, 'title') || 'New Post';
    const url = extractTagAttr(block, 'link', 'href') || extractTagContent(block, 'link') || feedUrl;
    const author = extractTagContent(block, 'name') || channelTitle;
    const publishedAt = extractTagContent(block, 'published') || extractTagContent(block, 'updated') || new Date().toISOString();
    const thumbnailUrl = extractTagAttr(block, 'media:thumbnail', 'url') || extractTagAttr(block, 'media:content', 'url') || '';
    const summaryRaw = extractTagContent(block, 'summary') || extractTagContent(block, 'content') || '';
    const summary = summaryRaw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
    return {
      creatorName: channelTitle,
      item: id ? {
        itemId: id,
        title,
        url,
        author,
        thumbnailUrl,
        avatarUrl: '',
        category: 'Feed Entry',
        isLive: false,
        summary,
        publishedAt
      } : null
    };
  }

  // RSS 2.0 <item>
  const headerPart = xmlText.split(/<item[\s>]/i)[0] || '';
  const channelTitle = extractTagContent(headerPart, 'title') || 'RSS Feed';
  const channelImg = extractTagContent(headerPart.match(/<image>([\s\S]*?)<\/image>/i)?.[1] || '', 'url') || '';
  const itemMatch = xmlText.match(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/i);
  if (!itemMatch) return { creatorName: channelTitle, item: null };
  const block = itemMatch[1];
  const guid = extractTagContent(block, 'guid');
  const link = extractTagContent(block, 'link') || extractTagAttr(block, 'link', 'href') || feedUrl;
  const title = extractTagContent(block, 'title') || 'New Article';
  const itemId = guid || link || title;
  const publishedAt = extractTagContent(block, 'pubDate') || extractTagContent(block, 'dc:date') || new Date().toISOString();
  const thumbnailUrl =
    extractTagAttr(block, 'media:thumbnail', 'url') ||
    extractTagAttr(block, 'media:content', 'url') ||
    extractTagAttr(block, 'enclosure', 'url') ||
    '';
  const descRaw = extractTagContent(block, 'description') || '';
  const summary = descRaw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);

  return {
    creatorName: channelTitle,
    avatarUrl: channelImg,
    item: itemId ? {
      itemId,
      title,
      url: link,
      author: channelTitle,
      thumbnailUrl,
      avatarUrl: channelImg,
      category: 'RSS Post',
      isLive: false,
      summary,
      publishedAt
    } : null
  };
}

/**
 * Fetch optional Twitch Helix app access token
 */
async function getTwitchAppAccessToken() {
  const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
  const clientSecret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;

  if (twitchAppTokenCache.token && twitchAppTokenCache.expiresAt > Date.now() + 60000) {
    return { token: twitchAppTokenCache.token, clientId };
  }

  const tokenUrl = `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`;
  const res = await fetchWithTimeout(tokenUrl, { method: 'POST' });
  if (!res.ok) {
    throw new Error(`Twitch OAuth returned HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data?.access_token) throw new Error('Twitch OAuth did not return access_token');
  twitchAppTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + ((Number(data.expires_in) || 3600) * 1000)
  };
  return { token: twitchAppTokenCache.token, clientId };
}

/**
 * Fetch live stream status for YouTube, Twitch, Kick, or RSS
 */
async function fetchLatestFeedState(alert) {
  const platform = String(alert.platform || 'youtube').toLowerCase();

  if (platform === 'youtube') {
    let channelId = normalizeYouTubeInput(alert.creatorIdentifier);
    let resolvedMeta = null;
    if (!/^UC[a-zA-Z0-9_-]{20,}$/.test(channelId)) {
      resolvedMeta = await resolveYouTubeChannel(alert.creatorIdentifier);
      channelId = resolvedMeta.channelId;
    }

    const xmlUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
    const res = await fetchWithTimeout(xmlUrl);
    if (!res.ok) throw new Error(`YouTube feed HTTP ${res.status}`);
    const xml = await res.text();
    const parsed = parseYouTubeFeedXml(xml);
    const item = parsed?.item || null;

    if (item && resolvedMeta?.avatarUrl && !item.avatarUrl) {
      item.avatarUrl = resolvedMeta.avatarUrl;
    }

    // If user requested live_only on YouTube, quickly verify whether latest video is an active live broadcast
    let isLive = false;
    if (item && alert.alertTypes === 'live_only' && item.url) {
      try {
        const watchRes = await fetchWithTimeout(item.url);
        if (watchRes.ok) {
          const watchHtml = await watchRes.text();
          isLive = /"isLiveNow":true|"isLive":true/i.test(watchHtml);
          item.isLive = isLive;
          if (isLive) item.category = 'Live Stream';
        }
      } catch {}
    }

    return {
      resolvedIdentifier: channelId,
      creatorName: parsed?.creatorName || resolvedMeta?.creatorName || alert.creatorName || channelId,
      isLive,
      item
    };
  }

  if (platform === 'twitch') {
    const login = normalizeHandleSlug(alert.creatorIdentifier, /twitch\.tv\/([a-zA-Z0-9_]+)/i);
    if (!login) throw new Error('Twitch username or URL is required');

    // Primary: Helix API when credentials are present
    const auth = await getTwitchAppAccessToken().catch(() => null);
    if (auth) {
      const headers = {
        'Client-ID': auth.clientId,
        Authorization: `Bearer ${auth.token}`
      };
      const [streamsRes, usersRes] = await Promise.all([
        fetchWithTimeout(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(login)}`, { headers }),
        fetchWithTimeout(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, { headers })
      ]);
      if (!streamsRes.ok) throw new Error(`Twitch Helix streams HTTP ${streamsRes.status}`);
      const streamsJson = await streamsRes.json();
      const usersJson = usersRes.ok ? await usersRes.json() : { data: [] };
      const stream = streamsJson?.data?.[0] || null;
      const user = usersJson?.data?.[0] || null;
      const creatorName = stream?.user_name || user?.display_name || login;
      const avatarUrl = user?.profile_image_url || '';

      if (!stream) {
        return { resolvedIdentifier: login, creatorName, isLive: false, item: null };
      }

      const thumb = (stream.thumbnail_url || '')
        .replace('{width}', '1280')
        .replace('{height}', '720');
      return {
        resolvedIdentifier: login,
        creatorName,
        isLive: true,
        item: {
          itemId: String(stream.id),
          title: stream.title || `${creatorName} is live on Twitch!`,
          url: `https://www.twitch.tv/${login}`,
          author: creatorName,
          thumbnailUrl: thumb,
          avatarUrl,
          category: stream.game_name || 'Just Chatting',
          isLive: true,
          publishedAt: stream.started_at || new Date().toISOString()
        }
      };
    }

    // Fallback: Public Twitch GQL check (no API key required)
    const gqlRes = await fetchWithTimeout('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: {
        'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        query: `query($login:String!){user(login:$login){id displayName profileImageURL(width:300) stream{id title createdAt previewImageURL(width:1280,height:720) game{name}}}}`,
        variables: { login }
      })
    });
    if (!gqlRes.ok) throw new Error(`Twitch public status check HTTP ${gqlRes.status}`);
    const gqlJson = await gqlRes.json();
    const user = gqlJson?.data?.user || null;
    if (!user) throw new Error(`Twitch channel "${login}" not found`);

    const stream = user.stream || null;
    const creatorName = user.displayName || login;
    if (!stream) {
      return { resolvedIdentifier: login, creatorName, isLive: false, item: null };
    }

    return {
      resolvedIdentifier: login,
      creatorName,
      isLive: true,
      item: {
        itemId: String(stream.id),
        title: stream.title || `${creatorName} is live on Twitch!`,
        url: `https://www.twitch.tv/${login}`,
        author: creatorName,
        thumbnailUrl: stream.previewImageURL || '',
        avatarUrl: user.profileImageURL || '',
        category: stream.game?.name || 'Live Stream',
        isLive: true,
        publishedAt: stream.createdAt || new Date().toISOString()
      }
    };
  }

  if (platform === 'kick') {
    const slug = normalizeHandleSlug(alert.creatorIdentifier, /kick\.com\/([a-zA-Z0-9_-]+)/i);
    if (!slug) throw new Error('Kick username or URL is required');

    const res = await fetchWithTimeout(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) throw new Error(`Kick API HTTP ${res.status}`);
    const data = await res.json();
    const creatorName = data?.user?.username || data?.slug || slug;
    const avatarUrl = data?.user?.profile_pic || '';
    const ls = data?.livestream || null;

    if (!ls) {
      return { resolvedIdentifier: slug, creatorName, isLive: false, item: null };
    }

    const catName = Array.isArray(ls.categories) && ls.categories[0] ? ls.categories[0].name : 'Live Stream';
    const thumb = ls.thumbnail?.url || '';
    return {
      resolvedIdentifier: slug,
      creatorName,
      isLive: true,
      item: {
        itemId: String(ls.id || `kick_${slug}_${ls.created_at || Date.now()}`),
        title: ls.session_title || `${creatorName} is live on Kick!`,
        url: `https://kick.com/${slug}`,
        author: creatorName,
        thumbnailUrl: thumb,
        avatarUrl,
        category: catName,
        isLive: true,
        publishedAt: ls.created_at || new Date().toISOString()
      }
    };
  }

  if (platform === 'rss') {
    const feedUrl = String(alert.creatorIdentifier || '').trim();
    if (!/^https?:\/\//i.test(feedUrl)) {
      throw new Error('RSS feed URL must start with http:// or https://');
    }
    const res = await fetchWithTimeout(feedUrl, {
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }
    });
    if (!res.ok) throw new Error(`RSS feed HTTP ${res.status}`);
    const xml = await res.text();
    const parsed = parseRssOrAtomXml(xml, feedUrl);
    if (!parsed) throw new Error('Invalid or empty RSS/Atom XML feed');
    return {
      resolvedIdentifier: feedUrl,
      creatorName: parsed.creatorName || alert.creatorName || feedUrl,
      isLive: false,
      item: parsed.item
    };
  }

  throw new Error(`Unsupported platform: ${platform}`);
}

/**
 * Anti-spam seeding on initial subscription: fetches latest state without posting to Discord
 */
async function seedAlertLatestState(alertInput) {
  const result = await fetchLatestFeedState(alertInput);
  return {
    resolvedIdentifier: result.resolvedIdentifier,
    creatorName: result.creatorName,
    lastItemId: result.item?.itemId || '',
    isLive: Boolean(result.isLive),
    item: result.item || null
  };
}

/**
 * Interpolate {creator}, {title}, {url}, {platform} variables & role/everyone ping prefix
 */
function formatPingAndMessage(alert, item) {
  const meta = PLATFORM_META[alert.platform] || PLATFORM_META.youtube;
  const creator = item.author || alert.creatorName || alert.creatorIdentifier;
  const title = item.title || 'New Notification';
  const url = item.url || '';
  const platformName = meta.name;

  let customText = String(alert.customMessage || '').trim();
  if (!customText) {
    customText = item.isLive
      ? `**{creator}** just went live on ${platformName}!`
      : `**{creator}** just posted a new update on ${platformName}!`;
  }

  customText = customText
    .replace(/\{creator\}/gi, creator)
    .replace(/\{title\}/gi, title)
    .replace(/\{url\}/gi, url)
    .replace(/\{platform\}/gi, platformName);

  let pingPrefix = '';
  const roleId = String(alert.pingRoleId || '').trim();
  if (roleId === 'everyone') {
    if (!customText.includes('@everyone')) pingPrefix = '@everyone ';
  } else if (roleId === 'here') {
    if (!customText.includes('@here')) pingPrefix = '@here ';
  } else if (/^\d{5,30}$/.test(roleId)) {
    const mention = `<@&${roleId}>`;
    if (!customText.includes(mention)) pingPrefix = `${mention} `;
  }

  return `${pingPrefix}${customText}`.trim();
}

/**
 * Build Discord Message Payload (Rich Branded Embed + "Watch Now" URL Button)
 */
function buildSocialAlertPayload(alert, item, options = {}) {
  const meta = PLATFORM_META[alert.platform] || PLATFORM_META.youtube;
  const isPremium = Boolean(options.isPremium);
  const creator = item.author || alert.creatorName || alert.creatorIdentifier;
  const ec = alert.embedConfig && typeof alert.embedConfig === 'object' ? alert.embedConfig : {};
  const interpolate = (val) => String(val || '')
    .replace(/\{creator\}/gi, creator)
    .replace(/\{title\}/gi, item.title || 'New Notification')
    .replace(/\{url\}/gi, item.url || '')
    .replace(/\{platform\}/gi, meta.name);

  const customColorCandidate = alert.customEmbedColor || ec.color || '';
  const embedColor = (isPremium && /^#[0-9A-Fa-f]{6}$/.test(customColorCandidate))
    ? customColorCandidate
    : meta.color;

  const brandAuthor = (isPremium && alert.customBrandTitle)
    ? alert.customBrandTitle
    : (ec.authorName ? interpolate(ec.authorName) : `${creator} • ${meta.name}`);

  const content = formatPingAndMessage(alert, item);

  const { createRichEmbed } = require('../bot/utils/embedBuilder');
  const fields = Array.isArray(ec.fields) && ec.fields.some(f => f && f.name && f.value)
    ? ec.fields.filter(f => f && f.name && f.value).slice(0, 24).map(f => ({
        name: interpolate(f.name),
        value: interpolate(f.value),
        inline: Boolean(f.inline)
      }))
    : [
        { name: 'Platform', value: meta.name, inline: true },
        { name: 'Category', value: item.category || (item.isLive ? 'Live Stream' : 'New Post'), inline: true }
      ];
  if (options.isTest) {
    fields.push({ name: 'Delivery Mode', value: 'Test Notification', inline: true });
  }

  const embedTitle = ec.title ? interpolate(ec.title) : (item.title || 'New Notification');
  const embedTitleUrl = ec.titleUrl || ec.url || (item.url && /^https?:\/\//i.test(item.url) ? item.url : undefined);
  const embedDesc = ec.description
    ? interpolate(ec.description)
    : (item.summary ? item.summary.slice(0, 500) : `New update posted by **${creator}** on **${meta.name}**.`);
  const embedThumb = ec.thumbnailUrl || (item.avatarUrl && /^https?:\/\//i.test(item.avatarUrl) ? item.avatarUrl : undefined);
  const embedImage = ec.imageUrl || ec.bannerUrl || (item.thumbnailUrl && /^https?:\/\//i.test(item.thumbnailUrl) ? item.thumbnailUrl : undefined);
  const embedFooter = options.isTest
    ? 'OmniBots Social Alerts (Test)'
    : (ec.footerText ? interpolate(ec.footerText) : `OmniBots • ${meta.name} Alerts`);

  const embed = createRichEmbed({
    color: embedColor,
    author: {
      name: brandAuthor,
      ...(ec.authorIconUrl || item.avatarUrl ? { iconURL: ec.authorIconUrl || item.avatarUrl } : {}),
      ...(ec.authorUrl || item.url ? { url: ec.authorUrl || item.url } : {})
    },
    title: embedTitle,
    url: embedTitleUrl && /^https?:\/\//i.test(embedTitleUrl) ? embedTitleUrl : undefined,
    description: embedDesc,
    thumbnail: embedThumb,
    image: embedImage,
    fields,
    footerText: embedFooter,
    footerIconURL: ec.footerIconUrl || undefined,
    timestamp: ec.timestamp === false || ec.timestamp === 'false' ? false : (item.publishedAt ? new Date(item.publishedAt) : new Date()),
    module: 'Social Alerts',
    status: item.isLive ? 'Live' : 'Published',
    isPremium
  });

  const components = [];
  if (item.url && /^https?:\/\//i.test(item.url)) {
    const watchBtn = new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel(meta.ctaLabel)
      .setURL(item.url);
    components.push(new ActionRowBuilder().addComponents(watchBtn));
  }

  return {
    content,
    embeds: [embed],
    components,
    allowedMentions: { parse: ['everyone', 'roles', 'users'] }
  };
}

/**
 * Send built notification to Discord using active bot client or REST fallback
 */
async function sendSocialAlertNotification(alert, item, options = {}) {
  const isPremium = options.isPremium !== undefined
    ? Boolean(options.isPremium)
    : await db.premiumStatus.isActive(alert.guildId).catch(() => false);

  const payload = buildSocialAlertPayload(alert, item, { ...options, isPremium });
  const jsonPayload = {
    content: payload.content,
    embeds: payload.embeds.map(e => (typeof e.toJSON === 'function' ? e.toJSON() : e)),
    components: payload.components.map(c => (typeof c.toJSON === 'function' ? c.toJSON() : c)),
    allowed_mentions: payload.allowedMentions
  };

  // Lazy require to avoid circular startup dependency
  let botManager = null;
  try {
    botManager = require('../bot/BotManager');
  } catch {}

  if (botManager && botManager.clients) {
    for (const [, client] of botManager.clients.entries()) {
      if (!client || !client.isReady || !client.isReady()) continue;
      if (!client.guilds.cache.has(alert.guildId)) continue;
      const channel = client.channels.cache.get(alert.targetChannelId) ||
        await client.channels.fetch(alert.targetChannelId).catch(() => null);
      if (channel && typeof channel.send === 'function') {
        await channel.send(payload);
        return { delivered: true, transport: 'gateway', botId: client.botId || 'primary' };
      }
    }
  }

  // REST Fallback (supports split Web/Worker mode)
  let token = (process.env.DISCORD_TOKEN || '').trim();
  if (!token) {
    const bots = await db.managedBots.list().catch(() => []);
    for (const b of bots) {
      if (b.tokenEncrypted) {
        token = decrypt(b.tokenEncrypted) || '';
        if (token) break;
      }
    }
  }

  if (!token) {
    throw new Error('No online bot client or token available to deliver notification to Discord.');
  }

  const rest = new REST({ version: '10', timeout: FETCH_TIMEOUT_MS, retries: 1 }).setToken(token);
  await rest.post(Routes.channelMessages(alert.targetChannelId), { body: jsonPayload });
  return { delivered: true, transport: 'rest' };
}

/**
 * Evaluate a single alert row and dispatch if new upload / new stream start detected
 */
async function checkSingleAlert(alert) {
  if (!alert || !alert.enabled || !alert.targetChannelId) return { checked: false };

  const guildSettings = await db.guilds.get(alert.guildId).catch(() => null);
  if (guildSettings?.modules && guildSettings.modules.socialAlerts === false) {
    return { checked: false, skipped: 'module_disabled' };
  }

  const latest = await fetchLatestFeedState(alert);
  const now = Date.now();
  const patch = {
    lastCheckedAt: now,
    lastError: '',
    creatorName: latest.creatorName || alert.creatorName
  };
  if (latest.resolvedIdentifier && latest.resolvedIdentifier !== alert.creatorIdentifier) {
    patch.creatorIdentifier = latest.resolvedIdentifier;
  }

  const isLivePlatform = alert.platform === 'twitch' || alert.platform === 'kick';
  let shouldNotify = false;

  if (isLivePlatform) {
    if (latest.isLive && latest.item) {
      // Notify only when transitioning from offline -> live OR a new stream session ID starts
      if (!alert.isLive || (latest.item.itemId && latest.item.itemId !== alert.lastItemId)) {
        shouldNotify = Boolean(alert.lastItemId !== latest.item.itemId || !alert.isLive);
      }
      patch.isLive = true;
      patch.lastItemId = latest.item.itemId || alert.lastItemId;
    } else {
      patch.isLive = false;
    }
  } else {
    // Upload / RSS feed platforms (YouTube, RSS)
    const item = latest.item;
    if (item && item.itemId) {
      const matchesFilter = alert.alertTypes === 'live_only' ? Boolean(latest.isLive) : true;
      if (item.itemId !== alert.lastItemId) {
        patch.lastItemId = item.itemId;
        patch.isLive = Boolean(latest.isLive);
        if (matchesFilter) {
          shouldNotify = true;
        }
      }
    }
  }

  if (shouldNotify && latest.item) {
    await sendSocialAlertNotification(alert, latest.item, { isTest: false });
  }

  await db.socialAlerts.update(alert.id, patch);
  return { checked: true, notified: shouldNotify };
}

/**
 * Run one complete poll pass across all enabled feeds
 */
async function pollSocialAlertsOnce() {
  if (isPolling) return { skipped: true };
  isPolling = true;
  let checkedCount = 0;
  let notifiedCount = 0;

  try {
    const alerts = await db.socialAlerts.listAllEnabled();
    for (const alert of alerts) {
      try {
        const res = await checkSingleAlert(alert);
        if (res.checked) checkedCount++;
        if (res.notified) notifiedCount++;
      } catch (err) {
        await db.socialAlerts.update(alert.id, {
          lastCheckedAt: Date.now(),
          lastError: (err?.message || 'Fetch error').slice(0, 240)
        }).catch(() => {});
        logger.warn(`Social Alert check failed [${alert.platform}:${alert.creatorIdentifier}]: ${err.message}`, 'SOCIAL_ALERTS');
      }
    }
  } catch (err) {
    logger.error('Social alerts polling pass failed', err, 'SOCIAL_ALERTS');
  } finally {
    isPolling = false;
  }

  return { checkedCount, notifiedCount };
}

/**
 * Start background 3-minute polling scheduler
 */
function startSocialAlertsScheduler(intervalMs = DEFAULT_POLL_INTERVAL_MS) {
  if (pollTimer) return pollTimer;
  pollTimer = setInterval(() => {
    pollSocialAlertsOnce().catch(err => {
      logger.warn(`Scheduled social alert poll error: ${err.message}`, 'SOCIAL_ALERTS');
    });
  }, intervalMs);

  if (typeof pollTimer.unref === 'function') {
    pollTimer.unref();
  }
  logger.info(`Social & Live Alerts poller active (every ${Math.round(intervalMs / 1000)}s)`, 'SOCIAL_ALERTS');
  return pollTimer;
}

function stopSocialAlertsScheduler() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  PLATFORM_META,
  FREE_ALERT_LIMIT,
  DEFAULT_POLL_INTERVAL_MS,
  FETCH_TIMEOUT_MS,
  decodeXmlText,
  parseYouTubeFeedXml,
  parseRssOrAtomXml,
  resolveYouTubeChannel,
  fetchLatestFeedState,
  seedAlertLatestState,
  buildSocialAlertPayload,
  sendSocialAlertNotification,
  checkSingleAlert,
  pollSocialAlertsOnce,
  startSocialAlertsScheduler,
  stopSocialAlertsScheduler
};
