/**
 * OmniBots - Central Single-ZIP License & Premium Lifecycle Manager
 * Enables in-place Free <-> OmniBots Premium (INR 99/mo or $1/mo) activation via license key,
 * offline grace caching, 6-hour background re-verification, Discord expiry warnings (7d / 3d / 24h),
 * and non-destructive downgrade on expiration without stopping bots or deleting data.
 */

const crypto = require('crypto');
const { EmbedBuilder, REST, Routes } = require('discord.js');
const { db, setupState, instanceSettings } = require('../shared');
const { decrypt } = require('../shared/config');
const logger = require('../shared/utils/logger');

const FREE_ALERT_LIMIT = 3;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const FETCH_TIMEOUT_MS = 8000;

const WARNING_MILESTONES = [
  { key: '24h', ms: 24 * 60 * 60 * 1000, label: '24 hours' },
  { key: '3d', ms: 3 * 24 * 60 * 60 * 1000, label: '3 days' },
  { key: '7d', ms: 7 * 24 * 60 * 60 * 1000, label: '7 days' }
];

let schedulerTimer = null;
let isCycleRunning = false;

function maskLicenseKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
}

function getLicenseApiUrl() {
  return String(process.env.LICENSE_API_URL || '').trim();
}

function getDashboardRenewUrl() {
  const oauthUrl = String(process.env.DASHBOARD_URL || process.env.CALLBACK_URL || '').trim();
  if (oauthUrl) {
    try {
      const parsed = new URL(oauthUrl);
      return `${parsed.origin}/premium`;
    } catch {}
  }
  return 'https://omnibots.local/premium';
}

/**
 * Verify optional self-hosted HMAC-signed offline license token:
 * Format: OB1.<base64url JSON payload>.<hex hmac sha256>
 */
function verifySignedOfflineKey(licenseKey, secret = '') {
  const verifySecret = String(secret || process.env.LICENSE_VERIFY_SECRET || '').trim();
  if (!verifySecret || !String(licenseKey || '').startsWith('OB1.')) {
    return null;
  }
  const parts = String(licenseKey).trim().split('.');
  if (parts.length !== 3) return null;
  const [, payloadB64, sigHex] = parts;
  const expectedSig = crypto
    .createHmac('sha256', verifySecret)
    .update(payloadB64)
    .digest('hex');

  const sigBuf = Buffer.from(sigHex, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, status: 'invalid', error: 'Invalid license signature.' };
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const expMs = Number(payload.expiresAt || payload.expires_at || payload.exp || 0);
    if (expMs > 0 && expMs <= Date.now()) {
      return { valid: false, status: 'expired', expiresAt: expMs, error: 'License key has expired.' };
    }
    return {
      valid: true,
      tier: 'premium',
      status: 'active',
      expiresAt: expMs,
      planLabel: payload.planLabel || 'OmniBots Premium',
      currency: payload.currency || 'INR',
      ownerId: payload.ownerId || ''
    };
  } catch {
    return { valid: false, status: 'invalid', error: 'Malformed license payload.' };
  }
}

/**
 * Verify a license key remotely via LICENSE_API_URL (8s timeout) or offline signed fallback
 */
async function callRemoteLicenseVerifier(licenseKey, options = {}) {
  const cleanKey = String(licenseKey || '').trim();
  if (!cleanKey) {
    return { valid: false, status: 'invalid', error: 'License key is required.' };
  }

  const apiUrl = options.apiUrl !== undefined ? String(options.apiUrl || '').trim() : getLicenseApiUrl();
  const fetchFn = options.fetchImpl || globalThis.fetch;

  // Allow signed offline token when LICENSE_VERIFY_SECRET is set and no remote API overrides it
  const signedAttempt = verifySignedOfflineKey(cleanKey, options.verifySecret);
  if (signedAttempt && !apiUrl) {
    return signedAttempt;
  }

  if (!apiUrl) {
    if (signedAttempt) return signedAttempt;
    return {
      valid: false,
      status: 'unconfigured',
      error: 'No LICENSE_API_URL configured on this server to validate license keys.'
    };
  }

  try {
    const instMeta = setupState.getPublicSetupMeta();
    const res = await fetchFn(apiUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'OmniBots-LicenseClient/2.0'
      },
      body: JSON.stringify({
        licenseKey: cleanKey,
        product: 'omnibots',
        instanceTitle: instMeta?.panelName || 'OmniBots'
      })
    });

    const data = await res.json().catch(() => ({}));
    if (res.status >= 500) {
      throw new Error(`License server HTTP ${res.status}`);
    }

    const rawStatus = String(data.status || (data.valid || data.active ? 'active' : 'invalid')).toLowerCase();
    const expiresAtRaw = data.expiresAt ?? data.expires_at ?? 0;
    const expiresAt = typeof expiresAtRaw === 'string'
      ? (Date.parse(expiresAtRaw) || 0)
      : Number(expiresAtRaw || 0);

    const isExplicitlyInactive = ['expired', 'revoked', 'invalid', 'canceled', 'cancelled'].includes(rawStatus);
    const isExpiredByDate = expiresAt > 0 && expiresAt <= Date.now();
    const isValid = Boolean((data.valid === true || data.active === true || rawStatus === 'active') && !isExplicitlyInactive && !isExpiredByDate);

    if (!res.ok || !isValid) {
      return {
        valid: false,
        tier: 'free',
        status: isExpiredByDate ? 'expired' : (isExplicitlyInactive ? rawStatus : 'invalid'),
        expiresAt,
        error: data.error || data.message || (isExpiredByDate ? 'License key has expired.' : 'License key could not be verified.')
      };
    }

    return {
      valid: true,
      tier: 'premium',
      status: 'active',
      expiresAt,
      planLabel: String(data.planLabel || data.plan || 'OmniBots Premium'),
      currency: String(data.currency || 'INR').toUpperCase() === 'USD' ? 'USD' : 'INR',
      ownerId: String(data.ownerId || data.owner_id || '')
    };
  } catch (err) {
    return {
      valid: false,
      unreachable: true,
      error: err.message || 'License server unreachable.'
    };
  }
}

/**
 * Pause excess active social feeds (> 3/guild) non-destructively without deleting any records
 */
async function enforceFreeTierLimits() {
  let pausedCount = 0;
  try {
    const allAlerts = await db.socialAlerts.listAll();
    const byGuild = new Map();
    for (const alert of allAlerts) {
      if (!byGuild.has(alert.guildId)) byGuild.set(alert.guildId, []);
      byGuild.get(alert.guildId).push(alert);
    }

    for (const [guildId, list] of byGuild.entries()) {
      const guildPremEnv = String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true';
      if (guildPremEnv) continue;
      const guildDoc = await db.guilds.get(guildId).catch(() => null);
      if (guildDoc && (guildDoc.is_premium === true || guildDoc.isPremium === true)) continue;

      const enabledList = list
        .filter(a => a.enabled)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

      for (let i = FREE_ALERT_LIMIT; i < enabledList.length; i++) {
        await db.socialAlerts.update(enabledList[i].id, {
          enabled: false,
          pausedReason: 'free_tier_limit'
        });
        pausedCount++;
      }
    }
  } catch (err) {
    logger.warn(`Could not enforce free tier alert cap: ${err.message}`, 'LICENSE');
  }
  return { pausedCount };
}

/**
 * Re-enable feeds previously paused due to expiration/downgrade when Premium is reactivated
 */
async function resumePremiumFeaturesAfterActivation() {
  let resumedCount = 0;
  try {
    const allAlerts = await db.socialAlerts.listAll();
    for (const alert of allAlerts) {
      if (!alert.enabled && alert.pausedReason === 'free_tier_limit') {
        await db.socialAlerts.update(alert.id, {
          enabled: true,
          pausedReason: ''
        });
        resumedCount++;
      }
    }
  } catch (err) {
    logger.warn(`Could not auto-resume paused alerts: ${err.message}`, 'LICENSE');
  }
  return { resumedCount };
}

/**
 * Switch dashboard non-destructively to Free tier on expiration/revocation while preserving all DB records
 */
async function handleExpirationDowngrade(licenseRecord = null, nextStatus = 'expired') {
  const current = licenseRecord || (await db.systemLicense.get());
  const normalizedStatus = nextStatus === 'revoked' ? 'revoked' : 'expired';
  const updated = await db.systemLicense.set({
    tier: 'free',
    status: normalizedStatus,
    downgradedAt: current.downgradedAt || Date.now(),
    planLabel: 'Free Core'
  });
  const limitRes = await enforceFreeTierLimits();
  logger.warn(
    `OmniBots Premium ${normalizedStatus}. Switched instance cleanly to Free Core tier (paused ${limitRes.pausedCount} extra alert feed(s); bots remain online).`,
    'LICENSE'
  );
  return { license: updated, pausedAlerts: limitRes.pausedCount };
}

/**
 * Activate a license key and persist to system_license + optional .env
 */
async function activateLicense(licenseKey, options = {}) {
  const cleanKey = String(licenseKey || '').trim();
  const verification = await callRemoteLicenseVerifier(cleanKey, options);

  if (verification.unreachable) {
    const cached = await db.systemLicense.get();
    if (cached.licenseKey === cleanKey && cached.tier === 'premium' && (!cached.expiresAt || cached.expiresAt > Date.now())) {
      const graced = await db.systemLicense.set({
        status: 'offline_grace',
        lastVerifiedAt: Date.now()
      });
      return { success: true, offlineGrace: true, license: graced, resumedAlerts: 0 };
    }
    return {
      success: false,
      error: `Unable to reach license server (${verification.error}). Check LICENSE_API_URL or network connectivity.`
    };
  }

  if (!verification.valid) {
    if (verification.status === 'expired' || verification.status === 'revoked') {
      const cur = await db.systemLicense.get();
      if (cur.licenseKey === cleanKey) {
        await handleExpirationDowngrade(cur, verification.status);
      }
    }
    return {
      success: false,
      status: verification.status || 'invalid',
      error: verification.error || 'License verification failed.'
    };
  }

  const prev = await db.systemLicense.get();
  // Reset milestone warning history if license was renewed with a newer expiration date
  const resetWarnings = prev.licenseKey !== cleanKey || Number(verification.expiresAt || 0) > Number(prev.expiresAt || 0);

  const saved = await db.systemLicense.set({
    licenseKey: cleanKey,
    tier: 'premium',
    status: 'active',
    expiresAt: verification.expiresAt || 0,
    lastVerifiedAt: Date.now(),
    warningsSent: resetWarnings ? {} : (prev.warningsSent || {}),
    planLabel: verification.planLabel || 'OmniBots Premium',
    currency: verification.currency || prev.currency || 'INR',
    ownerId: verification.ownerId || prev.ownerId || '',
    downgradedAt: 0
  });

  if (options.saveEnv !== false && !process.env.DATA_DIR) {
    try {
      instanceSettings.updateDotEnv({ LICENSE_KEY: cleanKey });
    } catch {}
  }

  const { resumedCount } = await resumePremiumFeaturesAfterActivation();
  logger.success(`OmniBots Premium activated cleanly (${saved.planLabel}, resumed ${resumedCount} feed(s)).`, 'LICENSE');
  return {
    success: true,
    license: saved,
    resumedAlerts: resumedCount,
    message: resumedCount > 0
      ? `OmniBots Premium activated! Restored ${resumedCount} previously paused feed(s) and web forms.`
      : 'OmniBots Premium activated cleanly!'
  };
}

/**
 * Deactivate license and revert non-destructively to Free Core tier
 */
async function deactivateLicense(options = {}) {
  await db.systemLicense.clear();
  if (options.saveEnv !== false && !process.env.DATA_DIR) {
    try {
      instanceSettings.updateDotEnv({ LICENSE_KEY: '' });
    } catch {}
  }
  const { pausedCount } = await enforceFreeTierLimits();
  const current = await db.systemLicense.get();
  return {
    success: true,
    license: current,
    pausedAlerts: pausedCount,
    message: pausedCount > 0
      ? `Switched to Free Core tier. Paused ${pausedCount} extra social feed(s) non-destructively.`
      : 'Switched to Free Core tier. All saved settings remain intact.'
  };
}

/**
 * Dispatch a Discord DM (and channel fallback on DM failure / 50007) warning before license expiration
 */
async function dispatchExpiryWarning(license, milestone, options = {}) {
  const expiresAtMs = Number(license.expiresAt || 0);
  if (!expiresAtMs) return { sent: false, reason: 'no_expiry' };

  const unixSec = Math.floor(expiresAtMs / 1000);
  const renewUrl = options.renewUrl || getDashboardRenewUrl();

  const embed = new EmbedBuilder()
    .setColor('#F59E0B')
    .setTitle(`OmniBots Premium Expiring in ${milestone.label}`)
    .setDescription(
      `Your **OmniBots Premium** license expires on <t:${unixSec}:F> (<t:${unixSec}:R>).\n\n` +
      '**What happens if it expires (Non-Destructive):**\n' +
      '- All Discord bots remain online and all saved data stays intact.\n' +
      '- Dashboard reverts to the **Free Core** tier.\n' +
      '- Public Custom Website Forms temporarily pause until renewed.\n' +
      `- Social & Live Alerts keep your first **${FREE_ALERT_LIMIT} active feeds per server** running and safely pause extras.\n\n` +
      `Renew directly on your dashboard: ${renewUrl}`
    )
    .setFooter({ text: 'OmniBots License Monitor • INR 99/mo or $1/mo' })
    .setTimestamp();

  let botManager = options.botManager || null;
  if (!botManager) {
    try { botManager = require('../bot/BotManager').botManager; } catch {}
  }

  const clients = [];
  if (botManager && botManager.clients) {
    for (const c of botManager.clients.values()) {
      if (c && (!c.isReady || c.isReady())) clients.push(c);
    }
  }

  // Gather candidate owner user IDs
  const ownerIds = new Set();
  if (license.ownerId) ownerIds.add(String(license.ownerId));
  if (process.env.OWNER_ID) {
    String(process.env.OWNER_ID).split(',').map(s => s.trim()).filter(Boolean).forEach(id => ownerIds.add(id));
  }
  const oauthCfg = await db.oauthConfig.get().catch(() => null);
  if (oauthCfg?.linkedDiscordId) ownerIds.add(String(oauthCfg.linkedDiscordId));

  const fallbackChannelIds = [];
  for (const client of clients) {
    if (client.guilds?.cache) {
      for (const guild of client.guilds.cache.values()) {
        if (guild.ownerId) ownerIds.add(String(guild.ownerId));
        const gCfg = await db.guilds.get(guild.id).catch(() => null);
        const modLog = gCfg?.logging?.channels?.moderation || gCfg?.logChannelId || gCfg?.adminLogChannelId || '';
        if (modLog) fallbackChannelIds.push({ guildId: guild.id, channelId: modLog, client });
      }
    }
  }

  let dmDelivered = 0;
  let dmBlocked50007 = 0;
  let channelDelivered = 0;

  // 1. Try direct messages via active Discord bot client(s)
  if (clients.length > 0 && ownerIds.size > 0) {
    const primaryClient = clients[0];
    for (const userId of ownerIds) {
      try {
        const user = await primaryClient.users.fetch(userId);
        if (user && typeof user.send === 'function') {
          await user.send({ embeds: [embed] });
          dmDelivered++;
        }
      } catch (err) {
        if (err?.code === 50007 || String(err?.message || '').includes('50007')) {
          dmBlocked50007++;
        }
      }
    }
  }

  // 2. Fallback to admin/log channel if DM failed/closed or no DM delivered
  if (dmDelivered === 0 && fallbackChannelIds.length > 0) {
    for (const target of fallbackChannelIds) {
      try {
        const ch = target.client.channels?.cache?.get(target.channelId) ||
          await target.client.channels?.fetch?.(target.channelId).catch(() => null);
        if (ch && typeof ch.send === 'function') {
          await ch.send({ embeds: [embed] });
          channelDelivered++;
          break;
        }
      } catch {}
    }
  } else if (dmDelivered === 0 && channelDelivered === 0 && fallbackChannelIds.length === 0) {
    // REST channel fallback check when running dashboard without gateway client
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
    if (token) {
      const gList = [];
      try {
        const allAlerts = await db.socialAlerts.listAll();
        for (const a of allAlerts) {
          if (a.guildId && !gList.includes(a.guildId)) gList.push(a.guildId);
        }
      } catch {}
      for (const gid of gList) {
        const gCfg = await db.guilds.get(gid).catch(() => null);
        const modLog = gCfg?.logging?.channels?.moderation || gCfg?.logChannelId || '';
        if (modLog) {
          try {
            const rest = new REST({ version: '10', timeout: FETCH_TIMEOUT_MS, retries: 1 }).setToken(token);
            await rest.post(Routes.channelMessages(modLog), { embeds: [embed.toJSON()] });
            channelDelivered++;
            break;
          } catch {}
        }
      }
    }
  }

  return {
    sent: dmDelivered > 0 || channelDelivered > 0,
    milestone: milestone.key,
    dmDelivered,
    dmBlocked50007,
    channelDelivered
  };
}

/**
 * Evaluate 7d / 3d / 24h warning milestones and update warnings_sent_json idempotently
 */
async function checkAndDispatchExpiryWarnings(licenseRecord = null, options = {}) {
  const license = licenseRecord || (await db.systemLicense.get());
  if (!license || license.tier !== 'premium' || !['active', 'offline_grace'].includes(license.status)) {
    return { checked: false, reason: 'not_active_premium' };
  }
  if (!license.expiresAt || license.expiresAt <= Date.now()) {
    return { checked: false, reason: 'no_future_expiry' };
  }

  const remainingMs = license.expiresAt - Date.now();
  // Select the most urgent milestone threshold reached
  let targetMilestone = null;
  for (const m of WARNING_MILESTONES) {
    if (remainingMs <= m.ms) {
      targetMilestone = m;
      break;
    }
  }

  if (!targetMilestone) {
    return { checked: true, sent: false, reason: 'above_7d_threshold' };
  }

  const sentMap = { ...(license.warningsSent || {}) };
  if (sentMap[targetMilestone.key]) {
    return { checked: true, sent: false, reason: 'already_sent', milestone: targetMilestone.key };
  }

  const dispatchRes = await dispatchExpiryWarning(license, targetMilestone, options);
  // Record milestone so the warning does not spam repeated 6h checks
  sentMap[targetMilestone.key] = Date.now();
  await db.systemLicense.set({ warningsSent: sentMap });

  return {
    checked: true,
    sent: dispatchRes.sent,
    milestone: targetMilestone.key,
    dispatchRes
  };
}

/**
 * Periodic 6-hour verification, expiry check & warning cycle
 */
async function runLicenseMaintenanceCycle(options = {}) {
  if (isCycleRunning) return { skipped: true };
  isCycleRunning = true;

  try {
    let license = await db.systemLicense.get();

    // Auto-bootstrap LICENSE_KEY from .env if system_license table has no key yet
    const envKey = String(process.env.LICENSE_KEY || '').trim();
    if (!license.licenseKey && envKey) {
      const actRes = await activateLicense(envKey, { ...options, saveEnv: false });
      license = actRes.license || (await db.systemLicense.get());
    }

    if (!license.licenseKey) {
      return { tier: license.tier, status: license.status, action: 'no_key' };
    }

    // Immediate expiration check against cached expiresAt
    if (license.expiresAt > 0 && license.expiresAt <= Date.now()) {
      if (license.tier === 'premium' || license.status === 'active' || license.status === 'offline_grace') {
        const down = await handleExpirationDowngrade(license, 'expired');
        return { tier: 'free', status: 'expired', action: 'downgraded_local_expiry', pausedAlerts: down.pausedAlerts };
      }
      return { tier: 'free', status: license.status, action: 'already_expired' };
    }

    // Re-verify against LICENSE_API_URL (when configured)
    const apiUrl = options.apiUrl !== undefined ? String(options.apiUrl || '').trim() : getLicenseApiUrl();
    if (apiUrl) {
      const check = await callRemoteLicenseVerifier(license.licenseKey, options);
      if (check.unreachable) {
        // Offline resilience: preserve cached Premium status until expiresAt passes
        if (license.tier === 'premium') {
          license = await db.systemLicense.set({ status: 'offline_grace', lastVerifiedAt: Date.now() });
        }
      } else if (!check.valid) {
        const down = await handleExpirationDowngrade(license, check.status || 'expired');
        return { tier: 'free', status: down.license.status, action: 'downgraded_remote', pausedAlerts: down.pausedAlerts };
      } else {
        const resetWarnings = Number(check.expiresAt || 0) > Number(license.expiresAt || 0);
        license = await db.systemLicense.set({
          tier: 'premium',
          status: 'active',
          expiresAt: check.expiresAt || license.expiresAt || 0,
          lastVerifiedAt: Date.now(),
          warningsSent: resetWarnings ? {} : (license.warningsSent || {}),
          planLabel: check.planLabel || license.planLabel || 'OmniBots Premium',
          ownerId: check.ownerId || license.ownerId || '',
          downgradedAt: 0
        });
      }
    }

    // Dispatch milestone warning (7d / 3d / 24h) if approaching expiration
    const warningOutcome = await checkAndDispatchExpiryWarnings(license, options);
    return {
      tier: license.tier,
      status: license.status,
      expiresAt: license.expiresAt,
      warningOutcome
    };
  } catch (err) {
    logger.warn(`License maintenance cycle error: ${err.message}`, 'LICENSE');
    return { error: err.message };
  } finally {
    isCycleRunning = false;
  }
}

/**
 * Return safe UI summary for views & API endpoints
 */
async function getLicenseStatusView() {
  const lic = await db.systemLicense.get().catch(() => ({
    licenseKey: '',
    tier: 'free',
    status: 'inactive',
    expiresAt: 0,
    lastVerifiedAt: 0,
    warningsSent: {},
    planLabel: 'Free Core',
    currency: 'INR',
    downgradedAt: 0
  }));

  const envPrem = String(process.env.OMNIBOTS_PREMIUM || '').toLowerCase() === 'true';
  const now = Date.now();
  const isExpiredByTime = lic.expiresAt > 0 && lic.expiresAt <= now;
  const isPremiumActive = envPrem || (lic.tier === 'premium' && ['active', 'offline_grace'].includes(lic.status) && !isExpiredByTime);

  const showExpiredBanner = !envPrem && lic.tier === 'free' && ['expired', 'revoked'].includes(lic.status);
  const remainingMs = lic.expiresAt > now ? lic.expiresAt - now : 0;
  const remainingDays = remainingMs > 0 ? Math.ceil(remainingMs / 86400000) : 0;

  return {
    isPremiumActive,
    envOverride: envPrem,
    tier: isPremiumActive ? 'premium' : 'free',
    status: envPrem ? 'active' : (isExpiredByTime && lic.tier === 'premium' ? 'expired' : lic.status),
    maskedKey: maskLicenseKey(lic.licenseKey),
    hasKey: Boolean(lic.licenseKey),
    expiresAt: lic.expiresAt || 0,
    remainingMs,
    remainingDays,
    lastVerifiedAt: lic.lastVerifiedAt || 0,
    planLabel: envPrem ? 'OmniBots Premium (ENV)' : (isPremiumActive ? (lic.planLabel || 'OmniBots Premium') : 'Free Core'),
    currency: lic.currency || 'INR',
    showExpiredBanner,
    hasRemoteApi: Boolean(getLicenseApiUrl()),
    downgradedAt: lic.downgradedAt || 0
  };
}

/**
 * Start background 6-hour license verification & warning scheduler cleanly
 */
function startLicenseScheduler(intervalMs = CHECK_INTERVAL_MS) {
  if (schedulerTimer) return schedulerTimer;
  schedulerTimer = setInterval(() => {
    runLicenseMaintenanceCycle().catch(err => {
      logger.warn(`Scheduled license check warning: ${err.message}`, 'LICENSE');
    });
  }, intervalMs);

  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
  logger.info(`License verification & expiry warning monitor active (every ${Math.round(intervalMs / 3600000)}h)`, 'LICENSE');
  return schedulerTimer;
}

function stopLicenseScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

module.exports = {
  FREE_ALERT_LIMIT,
  CHECK_INTERVAL_MS,
  WARNING_MILESTONES,
  maskLicenseKey,
  verifySignedOfflineKey,
  callRemoteLicenseVerifier,
  enforceFreeTierLimits,
  resumePremiumFeaturesAfterActivation,
  handleExpirationDowngrade,
  activateLicense,
  deactivateLicense,
  dispatchExpiryWarning,
  checkAndDispatchExpiryWarnings,
  runLicenseMaintenanceCycle,
  getLicenseStatusView,
  startLicenseScheduler,
  stopLicenseScheduler
};
