/**
 * OmniBots Comprehensive E2E Test Suite
 * Tests all core subsystems: Zero-Env engine, Multi-Adapter DB, Dual CommandContext,
 * Command Router, Tickets, Applications, Dynamic Invite Card Generator, Express Dashboard & Legal Routes.
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');

if (!process.env.DATA_DIR) {
  const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibots-e2e-'));
  process.env.DATA_DIR = isolatedDir;
  process.on('exit', () => {
    try { fs.rmSync(isolatedDir, { recursive: true, force: true }); } catch {}
  });
}

function dispatchHttp(app, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    let rawBody = '';
    const hdrs = { host: 'localhost:3000', ...headers };
    if (body !== null && body !== undefined) {
      if (typeof body === 'object') {
        rawBody = JSON.stringify(body);
        if (!hdrs['content-type']) hdrs['content-type'] = 'application/json';
      } else {
        rawBody = String(body);
      }
      hdrs['content-length'] = Buffer.byteLength(rawBody);
    }

    const req = new Readable({
      read() {
        if (rawBody) this.push(rawBody);
        this.push(null);
      }
    });
    req.url = reqPath;
    req.originalUrl = reqPath;
    req.method = method.toUpperCase();
    req.headers = hdrs;
    req.socket = { encrypted: false, remoteAddress: '127.0.0.1', destroy: () => {}, setTimeout: () => {} };
    req.connection = req.socket;

    const res = new http.ServerResponse(req);
    const chunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    res.write = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return origWrite(chunk, encoding, cb);
    };
    res.end = (chunk, encoding, cb) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      const result = origEnd(chunk, encoding, cb);
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({
        status: res.statusCode,
        headers: res.getHeaders(),
        text,
        json,
      });
      return result;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) reject(err);
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function runIsolatedSetupTests() {
  process.env.PORT = '0';
  process.env.RUN_BOT_WORKER = 'false';
  const { db, setupState } = require('../shared');
  await db.init();
  const { app, server } = require('../dashboard/server');
  if (server && typeof server.unref === 'function') server.unref();
  const { initAdminCredentials } = require('../dashboard/middleware/auth');
  await initAdminCredentials();

  assert.strictEqual(setupState.isSetupCompletedSync(), false, 'Fresh instance must start with setupCompleted === false');

  // 1. Health check must stay open and fast even before setup
  const healthRes = await dispatchHttp(app, 'GET', '/health');
  assert.strictEqual(healthRes.status, 200);
  assert.strictEqual(healthRes.json.status, 'ok');
  assert.strictEqual(typeof healthRes.json.uptime, 'number');

  // Verify LiteSpeed timeout protections exist in server.js, app.js, database.js, BotManager.js, auth.js, botClient.js
  const srvSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'server.js'), 'utf8');
  const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const authSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'routes', 'auth.js'), 'utf8');
  const bcSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'middleware', 'botClient.js'), 'utf8');
  const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'shared', 'database.js'), 'utf8');
  const bmSrc = fs.readFileSync(path.join(__dirname, '..', 'bot', 'BotManager.js'), 'utf8');
  assert(fs.existsSync(path.join(__dirname, '..', 'app.js')), 'Root app.js entrypoint must exist for Hostinger lsnode');
  assert(srvSrc.includes('timeoutMs = 15000') && srvSrc.includes('504'), 'server.js must include 15s global request timeout middleware');
  assert(!srvSrc.includes('require.main === module'), 'server.js must NOT guard app.listen() with require.main === module');
  assert(!appJsSrc.includes('require.main === module'), 'app.js must NOT guard startup with require.main === module');
  assert(srvSrc.includes('app.listen(PORT, HOST'), 'server.js must call app.listen(PORT, HOST) unconditionally at top level');
  assert(authSrc.includes('AbortSignal.timeout(8000)'), 'auth.js OAuth fetches must use 8s AbortSignal.timeout');
  assert(bcSrc.includes('timeout: 8000') && bcSrc.includes('AbortSignal.timeout(8000)'), 'botClient REST calls must enforce 8s timeout');
  assert(
    dbSrc.includes('connectTimeout: 5000') &&
    dbSrc.includes('waitForConnections: true') &&
    dbSrc.includes('connectionLimit: 5') &&
    dbSrc.includes('enableKeepAlive: true') &&
    dbSrc.includes('connectionTimeoutMillis: 5000'),
    'database.js must configure 5s MySQL & PostgreSQL connection timeouts and keep-alive pools'
  );
  assert(bmSrc.includes('setTimeout') && bmSrc.includes('startSocialAlertsScheduler'), 'BotManager must start socialAlerts poller asynchronously via setTimeout');

  // 2. Global setup guard redirects uninitialized web & API routes to /setup
  for (const guarded of ['/', '/login', '/dashboard', '/dashboard/bots', '/api/bots']) {
    const r = await dispatchHttp(app, 'GET', guarded);
    assert.strictEqual(r.status, 302, `${guarded} must redirect to /setup before setup`);
    assert.strictEqual(r.headers.location, '/setup', `${guarded} redirect target must be /setup`);
  }

  // 3. Setup page renders cleanly (reordered 4-step wizard, density + theme preview, regression checks)
  const setupGet = await dispatchHttp(app, 'GET', '/setup');
  assert.strictEqual(setupGet.status, 200, 'GET /setup must return 200 when uninitialized');
  assert(setupGet.text.includes('Initialize Control Plane'), 'Setup page must render wizard heading');
  assert(setupGet.text.includes('Validate Token') && setupGet.text.includes('Test Connection'), 'Setup page must include token & DB tests');
  assert(setupGet.text.includes('Dashboard Appearance'), 'Setup page must include Appearance & Accent picker');
  assert(setupGet.text.includes('Surface Density'), 'Setup page must include Surface Density toggle');
  assert(setupGet.text.includes('dbPassword:'), 'collectDbPayload must use dbPassword so it never overwrites admin password');
  assert(setupGet.text.includes('break-all') && setupGet.text.includes('min-w-0 flex-1'), 'SQLite path box must wrap cleanly inside container');

  // 3b. Empty bot token check on /api/setup/validate-token
  const badValTok = await dispatchHttp(app, 'POST', '/api/setup/validate-token', {
    body: { token: '' }
  });
  assert.strictEqual(badValTok.status, 400);
  assert.strictEqual(badValTok.json.success, false);

  // 4. Test DB endpoint & Automatic State Restoration (SQLite pre-seeded with settings, bot_config, guild_settings)
  const { DatabaseSync } = require('node:sqlite');
  const { encrypt } = require('../shared/config');
  const seededDbPath = path.join(process.env.DATA_DIR, 'seeded-restore.db');
  const seededConn = new DatabaseSync(seededDbPath);
  seededConn.exec(`
    CREATE TABLE IF NOT EXISTS settings (setting_key TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS bot_config (bot_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS guild_settings (guild_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER DEFAULT 0);
  `);
  seededConn.prepare('INSERT INTO settings (setting_key, data, updated_at) VALUES (?, ?, ?)').run(
    'instanceConfig',
    JSON.stringify({ branding: { dashboardTitle: 'RestoredFleet', botDisplayName: 'RestoredBot' }, theme: { mode: 'light', density: 'compact', accentColor: '#10B981' } }),
    Date.now()
  );
  seededConn.prepare('INSERT INTO settings (setting_key, data, updated_at) VALUES (?, ?, ?)').run(
    'oauthConfig',
    JSON.stringify({ clientId: '554433221100998877', redirectUri: 'https://bot.example.com/auth/discord/callback' }),
    Date.now()
  );
  seededConn.prepare('INSERT INTO bot_config (bot_id, data, updated_at) VALUES (?, ?, ?)').run(
    'primary',
    JSON.stringify({ id: 'primary', name: 'RestoredBot', tag: 'RestoredBot#0001', clientId: '554433221100998877', tokenEncrypted: encrypt('mock.restored.token.value') }),
    Date.now()
  );
  seededConn.prepare('INSERT INTO guild_settings (guild_id, data, updated_at) VALUES (?, ?, ?)').run(
    'guild_restore_1',
    JSON.stringify({ guildId: 'guild_restore_1', modules: { automod: true, tickets: true, staff: true } }),
    Date.now()
  );
  seededConn.close();

  const inspectSeeded = await dispatchHttp(app, 'POST', '/api/setup/test-db', {
    body: { driver: 'sqlite', sqlitePath: seededDbPath }
  });
  assert.strictEqual(inspectSeeded.status, 200);
  assert.strictEqual(inspectSeeded.json.success, true);
  assert.strictEqual(inspectSeeded.json.restored.found, true, 'test-db must auto-detect existing DB records');
  assert.strictEqual(inspectSeeded.json.restored.dashboardTitle, 'RestoredFleet');
  assert.strictEqual(inspectSeeded.json.restored.clientId, '554433221100998877');
  assert.strictEqual(inspectSeeded.json.restored.hasBotToken, true, 'test-db must detect saved bot token in bot_config');
  assert.strictEqual(inspectSeeded.json.restored.guildSettingsCount, 1, 'test-db must count restored guild_settings');

  const testSqlite = await dispatchHttp(app, 'POST', '/api/setup/test-db', {
    body: { driver: 'sqlite' }
  });
  assert.strictEqual(testSqlite.status, 200);
  assert.strictEqual(testSqlite.json.success, true);

  const testBadPg = await dispatchHttp(app, 'POST', '/api/setup/test-db', {
    body: { driver: 'postgres', connectionMode: 'uri', connectionUri: '' }
  });
  assert.strictEqual(testBadPg.status, 400);
  assert.strictEqual(testBadPg.json.success, false);

  // 5. Validation failure on weak password
  const badSetup = await dispatchHttp(app, 'POST', '/api/setup/complete', {
    body: { username: 'ad', password: '123', confirmPassword: '123', dbChoice: 'sqlite' }
  });
  assert.strictEqual(badSetup.status, 400);
  assert.strictEqual(badSetup.json.success, false);

  // 6. Complete setup with Local SQLite + Theme/Accent + Admin user
  const { instanceSettings } = require('../shared');
  const okSetup = await dispatchHttp(app, 'POST', '/api/setup/complete', {
    body: {
      botDisplayName: 'SentinelBot',
      clientId: '998877665544332211',
      themeMode: 'light',
      density: 'compact',
      accentPreset: 'violet',
      accentColor: '#8B5CF6',
      username: 'rootadmin',
      password: 'StrongPassword#2026',
      confirmPassword: 'StrongPassword#2026',
      panelName: 'ObsidianFleet',
      dbChoice: 'sqlite',
    }
  });
  assert.strictEqual(okSetup.status, 200, `Expected 200 from setup/complete, got ${okSetup.status}: ${okSetup.text}`);
  assert.strictEqual(okSetup.json.success, true);
  assert.strictEqual(okSetup.json.redirectUrl, '/dashboard/bots?welcome=1');

  const persistedInst = instanceSettings.getInstanceSettings();
  assert.strictEqual(persistedInst.branding.botDisplayName, 'SentinelBot');
  assert.strictEqual(persistedInst.branding.dashboardTitle, 'ObsidianFleet');
  assert.strictEqual(persistedInst.theme.mode, 'light');
  assert.strictEqual(persistedInst.theme.density, 'compact');
  assert.strictEqual(persistedInst.theme.accentColor, '#8B5CF6');
  assert.strictEqual(persistedInst.discord.clientId, '998877665544332211');

  const setCookies = okSetup.headers['set-cookie'] || [];
  const sessionCookie = (Array.isArray(setCookies) ? setCookies : [setCookies])
    .map(c => String(c).split(';')[0])
    .join('; ');
  assert(sessionCookie.includes('omnibots_admin_sid='), 'Setup completion must auto-login and issue session cookie');

  // Verify SQLite file & admin_users row persisted
  assert.strictEqual(setupState.isSetupCompletedSync(), true, 'setup.json must record setupCompleted === true');
  assert(fs.existsSync(path.join(process.env.DATA_DIR, 'omnibots.db')), 'Local SQLite database file must be created');
  const createdAdmin = await db.admin.getAdmin('rootadmin');
  assert(createdAdmin && createdAdmin.username === 'rootadmin', 'admin_users row must exist in DB');

  // 7. After completion: GET /setup redirects cleanly (no dead-end 403 error screen), mutating /api/setup/* returns 403
  const lockGetAnon = await dispatchHttp(app, 'GET', '/setup');
  assert.strictEqual(lockGetAnon.status, 302, 'GET /setup must redirect cleanly after setup completion');
  assert.strictEqual(lockGetAnon.headers.location, '/login', 'Unauthenticated GET /setup must redirect to /login');
  const lockGetAuth = await dispatchHttp(app, 'GET', '/setup', {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(lockGetAuth.status, 302, 'Authenticated GET /setup must redirect cleanly');
  assert.strictEqual(lockGetAuth.headers.location, '/dashboard', 'Authenticated GET /setup must redirect to /dashboard');
  const lockPost = await dispatchHttp(app, 'POST', '/api/setup/complete', {
    body: { username: 'hacker', password: 'Password123!', confirmPassword: 'Password123!' }
  });
  assert.strictEqual(lockPost.status, 403, 'POST /api/setup/complete must return 403 once setup is complete');

  // Verify unified in-memory setupComplete cache & zero raw lockout strings
  const authMiddlewareSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'middleware', 'auth.js'), 'utf8');
  const setupRoutesSrc = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'routes', 'setup.js'), 'utf8');
  assert(!authMiddlewareSrc.includes('First-Run Setup Required'), 'auth.js must not return raw First-Run Setup Required text');
  assert(!authMiddlewareSrc.includes('permanently locked'), 'auth.js must not render permanently locked dead-end screen');
  assert(!setupRoutesSrc.includes('permanently locked'), 'setup.js must not render permanently locked dead-end screen');

  // Verify Edition-Aware /premium & menubar cleanup
  const { getPremiumConfig } = require('../shared/config');
  if (getPremiumConfig().isActive) {
    const premRedirect = await dispatchHttp(app, 'GET', '/premium', { headers: { cookie: sessionCookie } });
    assert.strictEqual(premRedirect.status, 302, 'Premium edition GET /premium must redirect to /dashboard');
    assert.strictEqual(premRedirect.headers.location, '/dashboard');
    const dashBots = await dispatchHttp(app, 'GET', '/dashboard/bots', { headers: { cookie: sessionCookie } });
    assert(dashBots.text.includes('premium-wordmark-badge'), 'Premium edition must display minimalist PREMIUM wordmark badge');
    assert(!dashBots.text.includes('aimsetu-top-banner'), 'Premium edition must hide top upgrade banner');
    assert(!dashBots.text.includes('href="/premium"'), 'Premium edition must remove /premium links from navbar, sidebar & footer');
  } else {
    const premPage = await dispatchHttp(app, 'GET', '/premium', { headers: { cookie: sessionCookie } });
    assert.strictEqual(premPage.status, 200, 'Normal edition GET /premium must render purchase showcase');
  }

  // 8. Access /dashboard/settings with authenticated session
  const settingsRes = await dispatchHttp(app, 'GET', '/dashboard/settings', {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(settingsRes.status, 200, `GET /dashboard/settings expected 200, got ${settingsRes.status}`);
  assert(settingsRes.text.includes('ObsidianFleet'), 'Settings page must show configured panelName');
  assert(settingsRes.text.includes('SentinelBot'), 'Settings page must show configured Bot Display Name');
  assert(settingsRes.text.includes('Verify &amp; Hot-Reload Bot'), 'Settings page must include hot-reload button');
  assert(settingsRes.text.includes('Download DB Backup'), 'Settings page must include DB backup export button');

  // 9. Update general branding, theme/accent, Discord OAuth2, DB test & SQLite export + credentials
  const genRes = await dispatchHttp(app, 'POST', '/api/settings/general', {
    headers: { cookie: sessionCookie },
    body: {
      botDisplayName: 'OmniPrime',
      dashboardTitle: 'OmniBots Pro',
      logoUrl: 'https://cdn.discordapp.com/embed/avatars/1.png'
    }
  });
  assert.strictEqual(genRes.status, 200);
  assert.strictEqual(genRes.json.branding.botDisplayName, 'OmniPrime');
  assert.strictEqual(setupState.getPanelName(), 'OmniBots Pro');

  const themeRes = await dispatchHttp(app, 'POST', '/api/settings/theme', {
    headers: { cookie: sessionCookie },
    body: { mode: 'system', density: 'comfortable', accentPreset: 'custom', accentColor: '#EC4899' }
  });
  assert.strictEqual(themeRes.status, 200);
  assert.strictEqual(themeRes.json.theme.mode, 'system');
  assert.strictEqual(themeRes.json.theme.density, 'comfortable');
  assert.strictEqual(themeRes.json.theme.accentColor, '#EC4899');
  assert(themeRes.json.palette.soft.includes('236, 72, 153'));

  const discordSaveRes = await dispatchHttp(app, 'POST', '/api/settings/discord', {
    headers: { cookie: sessionCookie },
    body: {
      clientId: '112233445566778899',
      clientSecret: 'super_secret_oauth_value',
      callbackUrl: 'https://bot.example.com/auth/discord/callback',
      hotReload: false
    }
  });
  assert.strictEqual(discordSaveRes.status, 200);
  assert.strictEqual(discordSaveRes.json.success, true);

  const dbTestRes = await dispatchHttp(app, 'POST', '/api/settings/database/test', {
    headers: { cookie: sessionCookie },
    body: { driver: 'sqlite', sqlitePath: path.join(process.env.DATA_DIR, 'omnibots.db') }
  });
  assert.strictEqual(dbTestRes.status, 200);
  assert.strictEqual(dbTestRes.json.success, true);

  const sqliteExportRes = await dispatchHttp(app, 'GET', '/api/database/export-sqlite', {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(sqliteExportRes.status, 200);
  assert(sqliteExportRes.headers['content-type'].includes('sqlite3'), 'SQLite backup endpoint must stream SQLite file');

  const credsRes = await dispatchHttp(app, 'POST', '/api/account/credentials', {
    headers: { cookie: sessionCookie },
    body: {
      currentPassword: 'StrongPassword#2026',
      newUsername: 'rootadmin',
      newPassword: 'UpdatedPassword#99',
      confirmPassword: 'UpdatedPassword#99'
    }
  });
  assert.strictEqual(credsRes.status, 200);
  assert.strictEqual(credsRes.json.success, true);

  // 10. Verify /login rejects old password and accepts new password
  const badLogin = await dispatchHttp(app, 'POST', '/login', {
    body: 'username=rootadmin&password=StrongPassword%232026',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  });
  assert.strictEqual(badLogin.status, 401, 'Old password must be rejected after credential update');

  const goodLogin = await dispatchHttp(app, 'POST', '/login', {
    body: 'username=rootadmin&password=UpdatedPassword%2399',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }
  });
  assert.strictEqual(goodLogin.status, 302, 'Updated password must authenticate and redirect');
  assert.strictEqual(goodLogin.headers.location, '/dashboard');

  // 11. Fleet Overview (/dashboard, /dashboard/bots), Live Console Logs API & Split-Pane EJS Compilation
  const { botManager } = require('../bot/BotManager');
  botManager.appendBotLog('bot_mock_1', 'success', 'READY', 'Simulated gateway online @ 38ms');
  const dashRes = await dispatchHttp(app, 'GET', '/dashboard', { headers: { cookie: sessionCookie } });
  assert.strictEqual(dashRes.status, 200, `GET /dashboard expected 200, got ${dashRes.status}`);
  assert(dashRes.text.includes('Active DB Driver'), '/dashboard must render System Telemetry Strip');
  assert(dashRes.text.includes('Live Console'), '/dashboard must include slide-over Live Console Drawer');

  const botsRes = await dispatchHttp(app, 'GET', '/dashboard/bots', { headers: { cookie: sessionCookie } });
  assert.strictEqual(botsRes.status, 200, `GET /dashboard/bots expected 200, got ${botsRes.status}`);
  assert(botsRes.text.includes('Avg Gateway Ping'), '/dashboard/bots must render Avg Gateway Ping metric');

  const logsRes = await dispatchHttp(app, 'GET', '/api/bots/bot_mock_1/logs', { headers: { cookie: sessionCookie } });
  assert.strictEqual(logsRes.status, 200, 'GET /api/bots/:botId/logs must return 200');
  assert.strictEqual(logsRes.json.success, true);
  assert(logsRes.json.logs.some(l => l.message.includes('38ms')), 'Live console API must return buffered bot logs');

  const configMod = require('../shared/config');
  assert.strictEqual(configMod.getPremiumConfig().purchaseModel, 'ONE_TIME_PURCHASE');
  assert.strictEqual(configMod.getPremiumConfig().buyUrl, 'https://topmate.io/your-link');

  for (const premPath of ['/premium', '/dashboard/premium']) {
    const premRes = await dispatchHttp(app, 'GET', premPath, { headers: { cookie: sessionCookie } });
    assert.strictEqual(premRes.status, 200, `GET ${premPath} expected 200, got ${premRes.status}`);
    assert(premRes.text.includes('omnibots-premium-page'), `${premPath} must scope animations inside .omnibots-premium-page`);
    assert(premRes.text.includes('prefers-reduced-motion'), `${premPath} must include prefers-reduced-motion fallback`);
    assert(premRes.text.includes('ONE_TIME_PURCHASE') && premRes.text.includes('&#8377;99') && premRes.text.includes('$1'), `${premPath} must show ONE_TIME_PURCHASE INR 99 / $1 pricing`);
    assert(!/\/month|\/mo\b|per month|monthly billing/i.test(premRes.text), `${premPath} must not contain any monthly subscription wording`);
    assert(premRes.text.includes('spotlight-card') && premRes.text.includes('Get OmniBots Premium') && premRes.text.includes('https://topmate.io/your-link'), `${premPath} must include spotlight cards & external Get OmniBots Premium CTA`);
    assert(premRes.text.includes('AI Assistant &amp; Smart Commands') && premRes.text.includes('Premium Only'), `${premPath} must showcase AI Assistant & Smart Commands as Premium Only`);
    assert(premRes.text.includes('Custom Branded Website Forms'), `${premPath} must showcase Custom Branded Website Forms & Applications`);
    assert(premRes.text.includes('Voice Channel Music'), `${premPath} must list Voice Channel Music in comparison/free tier`);
    assert(premRes.text.includes('Soon') && premRes.text.includes('https://bot.aimsetu.com'), `${premPath} must show Soon badge and Aim Setu CTA`);
  }

  // Test Multi-Channel Forms API + Web Form UI Customizer + Public /apply/:guildId/:formId Portal + Premium Toggle
  const webFormGuild = 'guild_web_test_1';
  const saveWebForm = await dispatchHttp(app, 'POST', `/api/guilds/${webFormGuild}/applications/forms`, {
    headers: { cookie: sessionCookie },
    body: {
      id: 'form_web_mod_1',
      name: 'Web Portal Moderator',
      description: 'Apply via our branded web portal',
      submission_mode: 'web',
      web_theme_config: {
        accentColor: '#10B981',
        surfaceStyle: 'glass',
        pageTheme: 'dark',
        headline: 'Join Our Moderation Team',
        submitText: 'Send Application',
        confirmationMessage: 'Received via Custom Website Form!'
      },
      questions: [{ id: 'wq1', prompt: 'Why moderate?', type: 'paragraph', required: true }]
    }
  });
  assert.strictEqual(saveWebForm.status, 200);
  assert.strictEqual(saveWebForm.json.form.submission_mode, 'web');
  assert.strictEqual(saveWebForm.json.form.web_theme_config.accentColor, '#10B981');

  // Non-premium guild cannot publish a public Website Form panel
  const blockedPublish = await dispatchHttp(app, 'POST', `/api/guilds/${webFormGuild}/applications/publish-panel`, {
    headers: { cookie: sessionCookie },
    body: { formId: 'form_web_mod_1', channelId: 'chan_1' }
  });
  assert.strictEqual(blockedPublish.status, 403);
  assert.strictEqual(blockedPublish.json.requiresPremium, true);

  // Enable guild Premium Preview toggle
  const premToggle = await dispatchHttp(app, 'POST', `/api/guilds/${webFormGuild}/premium/toggle`, {
    headers: { cookie: sessionCookie },
    body: { enabled: true }
  });
  assert.strictEqual(premToggle.status, 200);
  assert.strictEqual(premToggle.json.isPremium, true);

  // Public web form /apply/:guildId/:formId renders cleanly with custom headline & Discord server branding
  const publicApplyGet = await dispatchHttp(app, 'GET', `/apply/${webFormGuild}/form_web_mod_1`);
  assert.strictEqual(publicApplyGet.status, 200);
  assert(publicApplyGet.text.includes('Join Our Moderation Team'), 'Public web form must render custom headline');
  assert(publicApplyGet.text.includes('webform-card-glass'), 'Public web form must apply glass card surface style');

  // Public web form submission test using Admin Preview session fallback
  const publicSubmit = await dispatchHttp(app, 'POST', `/api/public/apply/${webFormGuild}/form_web_mod_1`, {
    headers: { cookie: sessionCookie },
    body: { answers: ['I love helping the community!'], testPreview: true }
  });
  assert.strictEqual(publicSubmit.status, 200, `Expected 200 on public web submit, got ${publicSubmit.status}: ${publicSubmit.text}`);
  assert.strictEqual(publicSubmit.json.success, true);
  assert(publicSubmit.json.confirmationMessage.includes('Received via Custom Website Form'));

  // Test Staff Hierarchy CRUD & Reorder API + staff_role_id
  const staffApiGuild = 'guild_staff_api_1';
  const saveStaffBase = await dispatchHttp(app, 'POST', `/api/guilds/${staffApiGuild}/staff/config`, {
    headers: { cookie: sessionCookie },
    body: { enabled: true, staffRoleId: 'role_base_staff_1' }
  });
  assert.strictEqual(saveStaffBase.status, 200);
  assert.strictEqual(saveStaffBase.json.config.staffRoleId, 'role_base_staff_1');

  const addHierRes = await dispatchHttp(app, 'POST', `/api/guilds/${staffApiGuild}/staff/hierarchy`, {
    headers: { cookie: sessionCookie },
    body: { rankTitle: 'Owner', roleId: 'role_owner_1', hierarchyLevel: 1 }
  });
  assert.strictEqual(addHierRes.status, 200);
  assert.strictEqual(addHierRes.json.hierarchy[0].rankTitle, 'Owner');
  assert.strictEqual(addHierRes.json.hierarchy[0].hierarchyLevel, 1);

  const secondTierId = addHierRes.json.hierarchy[1]?.id;
  if (secondTierId) {
    const moveUpRes = await dispatchHttp(app, 'POST', `/api/guilds/${staffApiGuild}/staff/hierarchy/${secondTierId}/move`, {
      headers: { cookie: sessionCookie },
      body: { direction: 'up' }
    });
    assert.strictEqual(moveUpRes.status, 200);
    assert.strictEqual(moveUpRes.json.hierarchy[0].id, secondTierId, 'Moving tier up must re-index hierarchy_level to #1');

    const delTierRes = await dispatchHttp(app, 'DELETE', `/api/guilds/${staffApiGuild}/staff/hierarchy/${secondTierId}`, {
      headers: { cookie: sessionCookie }
    });
    assert.strictEqual(delTierRes.status, 200);
    assert.strictEqual(delTierRes.json.hierarchy[0].hierarchyLevel, 1, 'Deleting tier must cleanly re-index remaining levels starting at #1');
  }

  const vmRes = await dispatchHttp(app, 'GET', '/dashboard/voice-music', { headers: { cookie: sessionCookie } });
  assert.strictEqual(vmRes.status, 200, `GET /dashboard/voice-music expected 200, got ${vmRes.status}`);
  assert(vmRes.text.includes('Voice Channel Music') && vmRes.text.includes('data-lucide="music"'), 'Voice Music preview page must render Lucide music icon and title');
  assert(vmRes.text.includes('Standard Core') && vmRes.text.includes('Soon'), 'Voice Music page must indicate inclusion in Standard Core with Soon badge');

  const notifyRes = await dispatchHttp(app, 'POST', '/api/premium/notify', {
    headers: { cookie: sessionCookie },
    body: { currency: 'INR' }
  });
  assert.strictEqual(notifyRes.status, 200);
  assert.strictEqual(notifyRes.json.success, true);

  const ejs = require('ejs');
  const loginHtml = ejs.render(
    fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'views', 'login.ejs'), 'utf8'),
    { panelName: 'OmniBots Pro', discordLoginEnabled: true, error: null, notice: null }
  );
  assert(loginHtml.includes('Sign in to OmniBots Pro'));
  assert(loginHtml.includes('/auth/discord/login'));
  assert(loginHtml.includes('bg-infra-grid'));

  // Compile check split-pane editors (welcomer.ejs, staff.ejs, probation.ejs)
  const viewsDir = path.join(__dirname, '..', 'dashboard', 'views');
  const mockLocals = {
    guild: { id: 'g1', name: 'Test Guild' },
    settings: { welcome: {}, farewell: {}, dm_blocked_count: 0 },
    channels: [{ id: 'c1', name: 'general' }],
    roles: [{ id: 'r1', name: 'Moderator' }],
    staffCfg: { enabled: true, hierarchy: [{ order: 1, name: 'Mod', roleId: 'r1' }] },
    rosterTiers: [],
    leaves: [],
    shifts: [],
    actions: [],
    formatElapsedDuration: () => '0m',
    probationCfg: { enabled: true, messageThreshold: 5, durationHours: 24 },
    queueItems: [],
    activeProbation: [],
    tab: 'welcomer',
    user: { username: 'rootadmin' },
    fleetBots: [],
    fleetGuilds: [],
    selectedBotId: 'primary',
    panelName: 'OmniBots Pro',
    isAdmin: true
  };
  for (const tpl of ['welcomer.ejs', 'staff.ejs', 'probation.ejs']) {
    const out = ejs.render(
      fs.readFileSync(path.join(viewsDir, tpl), 'utf8'),
      mockLocals,
      { filename: path.join(viewsDir, tpl) }
    );
    assert(out.includes('xl:col-span-7') && out.includes('xl:col-span-5'), `${tpl} must implement 2-column desktop split-pane layout`);
  }

  const socialViewHtml = ejs.render(
    fs.readFileSync(path.join(viewsDir, 'social-alerts.ejs'), 'utf8'),
    {
      ...mockLocals,
      alerts: [],
      isPremium: false,
      freeLimit: 3,
      activeCount: 0,
      platformMeta: require('../modules/socialAlerts').PLATFORM_META,
      tab: 'social-alerts'
    },
    { filename: path.join(viewsDir, 'social-alerts.ejs') }
  );
  assert(socialViewHtml.includes('Add Notification Feed') && socialViewHtml.includes('Live Embed Preview'), 'social-alerts.ejs must render feed form and live embed preview');

  // Verify /dashboard/:guildId/social-alerts and Free 3-feed cap vs Premium unlock over Express + SQLite
  const saGuildId = 'g_social_e2e_1';
  await db.guilds.update(saGuildId, { guildId: saGuildId, name: 'Social Test Guild', modules: { socialAlerts: true } });

  const saPageRes = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/social-alerts`, { headers: { cookie: sessionCookie } });
  assert.strictEqual(saPageRes.status, 200, `GET /dashboard/:guildId/social-alerts must render 200, got ${saPageRes.status}`);
  assert(saPageRes.text.includes('Add Notification Feed'), 'Rendered social-alerts page must include Add Notification Feed');

  const createdIds = [];
  for (let i = 1; i <= 3; i++) {
    const cr = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts`, {
      headers: { cookie: sessionCookie },
      body: {
        platform: i === 1 ? 'youtube' : i === 2 ? 'twitch' : 'kick',
        creatorIdentifier: `creator_${i}`,
        targetChannelId: 'ch_ann_1',
        pingRoleId: 'everyone',
        alertTypes: 'all',
        skipSeed: true
      }
    });
    assert.strictEqual(cr.status, 201, `Creating free alert #${i} must return 201, got ${cr.status}: ${cr.text}`);
    createdIds.push(cr.json.alert.id);
  }

  const fourthBlocked = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts`, {
    headers: { cookie: sessionCookie },
    body: {
      platform: 'rss',
      creatorIdentifier: 'https://example.com/feed.xml',
      targetChannelId: 'ch_ann_1',
      skipSeed: true
    }
  });
  assert.strictEqual(fourthBlocked.status, 403, '4th active feed in Free core must return 403');
  assert.strictEqual(fourthBlocked.json.requiresPremium, true, '4th feed block must signal requiresPremium: true');

  await db.premiumStatus.setGuildPremium(saGuildId, true);
  const fourthPremium = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts`, {
    headers: { cookie: sessionCookie },
    body: {
      platform: 'rss',
      creatorIdentifier: 'https://example.com/feed.xml',
      targetChannelId: 'ch_ann_1',
      customEmbedColor: '#123456',
      customBrandTitle: 'VIP Alerts',
      skipSeed: true
    }
  });
  assert.strictEqual(fourthPremium.status, 201, '4th feed must succeed once OmniBots Premium is enabled');
  createdIds.push(fourthPremium.json.alert.id);

  const toggleRes = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts/${createdIds[0]}/toggle`, {
    headers: { cookie: sessionCookie },
    body: { enabled: false }
  });
  assert.strictEqual(toggleRes.status, 200);
  assert.strictEqual(toggleRes.json.alert.enabled, false);

  for (const id of createdIds) {
    const delRes = await dispatchHttp(app, 'DELETE', `/api/guilds/${saGuildId}/social-alerts/${id}`, {
      headers: { cookie: sessionCookie }
    });
    assert.strictEqual(delRes.status, 200);
  }

  // Test Granular Audit & Event Logs (/dashboard/:guildId/logs & /api/guilds/:guildId/logs)
  const logsPage = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/logs`, {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(logsPage.status, 200, `GET /logs must return 200, got ${logsPage.status}`);
  for (const cat of ['Messages', 'Members &amp; Roles', 'Voice', 'Server Structure', 'Moderation &amp; Apps']) {
    assert(logsPage.text.includes(cat), `Logs page must include category: ${cat}`);
  }
  assert(logsPage.text.includes('Apply Default to All'), 'Logs page must render Apply Default to All helper');

  const saveLogsRes = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/logs`, {
    headers: { cookie: sessionCookie },
    body: {
      defaultChannelId: 'ch_log_default',
      ignoredChannels: ['ch_spam'],
      ignoredRoles: ['role_bot'],
      embedTemplate: {
        title: '{event_title}',
        description: '{description}',
        color: '#10B981',
        footerText: 'Custom Audit Footer',
        imageUrl: 'https://example.com/log-banner.png'
      },
      events: [
        { eventKey: 'message_delete', enabled: true, channelId: 'ch_msg_log' },
        { eventKey: 'voice_join', enabled: true, channelId: '' }
      ]
    }
  });
  assert.strictEqual(saveLogsRes.status, 200, `POST /logs failed: ${saveLogsRes.text}`);
  assert.strictEqual(saveLogsRes.json.configs.message_delete.enabled, true);
  assert.strictEqual(saveLogsRes.json.configs.message_delete.channelId, 'ch_msg_log');
  assert.deepStrictEqual(saveLogsRes.json.logging.ignoredChannels, ['ch_spam']);
  assert.deepStrictEqual(saveLogsRes.json.logging.ignoredRoles, ['role_bot']);

  const applyDefRes = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/logs/apply-default`, {
    headers: { cookie: sessionCookie },
    body: { channelId: 'ch_log_all' }
  });
  assert.strictEqual(applyDefRes.status, 200, `POST /logs/apply-default failed: ${applyDefRes.text}`);
  assert.strictEqual(applyDefRes.json.configs.command_usage.channelId, 'ch_log_all');

  // Test Welcomer page (Test buttons + Inline Rich Embed Editor) & nested embed save
  const welcomePage = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/welcomer`, {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(welcomePage.status, 200, `GET /welcomer must return 200, got ${welcomePage.status}`);
  assert(welcomePage.text.includes('Send Test Welcome'), 'Welcomer page must include Send Test Welcome button');
  assert(welcomePage.text.includes('Send Test Farewell'), 'Welcomer page must include Send Test Farewell button');
  assert(welcomePage.text.includes('Welcome Rich Embed Editor'), 'Welcomer page must embed inline Welcome Rich Embed Editor');

  const saveWelcomeRes = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/welcomer`, {
    headers: { cookie: sessionCookie },
    body: {
      welcomeEnabled: true,
      welcomeChannelId: 'ch_welcome',
      welcomeOutputMode: 'embed',
      welcomeMessage: 'Hello {user}!',
      welcomeEmbed: {
        title: 'Hey {username}',
        description: 'Welcome to {server} #{memberCount}',
        color: '#10B981',
        thumbnailUrl: '{user_avatar}',
        imageUrl: 'https://example.com/welcome.png',
        footerText: 'Enjoy your stay',
        fieldsJson: JSON.stringify([{ name: 'Server', value: '{server}', inline: true }])
      }
    }
  });
  assert.strictEqual(saveWelcomeRes.status, 200, `POST /welcomer failed: ${saveWelcomeRes.text}`);
  const savedWelcomeGuild = await db.guilds.get(saGuildId);
  assert.strictEqual(savedWelcomeGuild.welcome.outputMode, 'embed');
  assert.strictEqual(savedWelcomeGuild.welcome.embed.imageUrl, 'https://example.com/welcome.png');
  assert.strictEqual(savedWelcomeGuild.welcome.embed.fields.length, 1);

  // Test Custom Applications page + alias + form CRUD with display_card & pingRoleId
  const customAppsRedirect = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/custom-applications`, {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(customAppsRedirect.status, 302, 'GET /custom-applications should redirect to /applications?category=custom');

  const appsPage = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/applications`, {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(appsPage.status, 200, `GET /applications must return 200, got ${appsPage.status}`);
  assert(appsPage.text.includes('Custom Applications'), 'Applications page must display Custom Applications tab');
  assert(appsPage.text.includes('+ Builder'), 'Applications page must include + Builder quick preset');
  assert(appsPage.text.includes('Inline Rich Embed Editor'), 'Applications page must embed Inline Rich Embed Editor');

  const saveCustomApp = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/applications/forms`, {
    headers: { cookie: sessionCookie },
    body: {
      name: 'Builder Team',
      category: 'custom',
      outputMode: 'display_card',
      pingRoleId: 'role_reviewers',
      reviewChannelId: 'ch_reviews',
      submission_mode: 'discord_modal',
      panelEmbed: {
        title: 'Builder Team Application',
        description: 'Show us your best builds.',
        color: '#6366F1',
        imageUrl: 'https://example.com/builder-banner.png'
      },
      questions: [{ prompt: 'Portfolio link?', type: 'short', required: true }]
    }
  });
  assert.strictEqual(saveCustomApp.status, 200, `POST /applications/forms failed: ${saveCustomApp.text}`);
  assert.strictEqual(saveCustomApp.json.form.category, 'custom');
  assert.strictEqual(saveCustomApp.json.form.outputMode, 'display_card');
  assert.strictEqual(saveCustomApp.json.form.pingRoleId, 'role_reviewers');
  assert.strictEqual(saveCustomApp.json.form.panelEmbed.imageUrl, 'https://example.com/builder-banner.png');

  // Test Social Alerts page embeds Inline Rich Embed Editor
  const saPageCheck = await dispatchHttp(app, 'GET', `/dashboard/${saGuildId}/social-alerts`, {
    headers: { cookie: sessionCookie }
  });
  assert.strictEqual(saPageCheck.status, 200);
  assert(saPageCheck.text.includes('Inline Rich Embed Editor'), 'Social Alerts page must embed Inline Rich Embed Editor');

  // --- Full Edit Functionality & /ping Verification ---
  // 1) /ping GET & HEAD (unauthenticated, no Set-Cookie, Cache-Control: no-store)
  const pingGet = await dispatchHttp(app, 'GET', '/ping');
  assert.strictEqual(pingGet.status, 200, `GET /ping expected 200, got ${pingGet.status}`);
  assert.strictEqual(pingGet.headers['cache-control'], 'no-store', 'GET /ping must set Cache-Control: no-store');
  assert(!pingGet.headers['set-cookie'], 'GET /ping must not set session cookie');
  assert.strictEqual(pingGet.json.status, 'ok');
  assert.strictEqual(pingGet.json.service, 'omnibots');
  const pingHead = await dispatchHttp(app, 'HEAD', '/ping');
  assert.strictEqual(pingHead.status, 200, `HEAD /ping expected 200, got ${pingHead.status}`);
  assert.strictEqual(pingHead.text, '', 'HEAD /ping must have empty body');

  // 2) Ticket Panel create + edit + live deleted-message warning (code 10008)
  const createPanel = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/tickets/panels`, {
    headers: { cookie: sessionCookie },
    body: {
      title: 'Support V1',
      description: 'Initial ticket panel',
      color: '#5865F2',
      bannerUrl: 'https://example.com/banner-v1.png',
      thumbnailUrl: 'https://example.com/thumb-v1.png',
      footer: 'Footer V1',
      selectorStyle: 'buttons',
      supportRoleId: 'role_sup_1',
      logChannelId: 'ch_log_1'
    }
  });
  assert.strictEqual(createPanel.status, 200);
  const panelId = createPanel.json.panel.id;
  await db.ticketPanels.save(panelId, { channelId: 'ch_panel_1', messageId: 'msg_deleted_10008' });

  const { botManager: editBm } = require('../bot/BotManager');
  const savedClientsEdit = new Map(editBm.clients.entries());
  const editedPayloads = [];
  editBm.clients.set('edit_test_bot', {
    user: { id: '999', tag: 'EditBot#0001' },
    isReady: () => true,
    guilds: {
      cache: new Map([[saGuildId, {
        id: saGuildId,
        name: 'Edit Test Guild',
        iconURL: () => 'https://example.com/icon.png',
        channels: {
          cache: new Map([['ch_panel_1', {
            id: 'ch_panel_1',
            isTextBased: () => true,
            send: async (payload) => {
              if (global.__mockFailSend) {
                throw new Error('Missing Permissions');
              }
              const newId = `msg_resent_${editedPayloads.length + 1}`;
              editedPayloads.push({ mid: newId, resent: true, payload });
              return { id: newId, channelId: 'ch_panel_1' };
            },
            messages: {
              fetch: async (mid) => {
                if (mid === 'msg_deleted_10008' || mid === 'msg_deleted_fail_send') {
                  const err = new Error('Unknown Message');
                  err.code = 10008;
                  throw err;
                }
                return {
                  id: mid,
                  edit: async (payload) => { editedPayloads.push({ mid, payload }); return { id: mid }; }
                };
              }
            }
          }]]),
          fetch: async () => null
        }
      }]])
    }
  });

  // Edit ticket panel whose message was deleted -> auto-resends fresh message & persists new messageId!
  const editPanelDeleted = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/tickets/panels/${panelId}`, {
    headers: { cookie: sessionCookie },
    body: {
      title: 'Support V2',
      description: 'Updated ticket panel',
      color: '#10B981',
      outputMode: 'embed',
      bannerUrl: 'https://example.com/banner-v2.png',
      thumbnailUrl: 'https://example.com/thumb-v2.png',
      footer: 'Footer V2',
      supportRoleId: 'role_sup_2',
      logChannelId: 'ch_log_2'
    }
  });
  assert.strictEqual(editPanelDeleted.status, 200);
  assert.strictEqual(editPanelDeleted.json.liveUpdate.messageDeleted, true, 'Deleted ticket panel message must return messageDeleted=true');
  assert.strictEqual(editPanelDeleted.json.liveUpdate.resent, true, 'Deleted ticket panel message must auto-resend fresh copy');
  assert.strictEqual(editPanelDeleted.json.liveUpdate.updated, true, 'Auto-resent ticket panel must report updated=true');
  assert(editPanelDeleted.json.liveUpdate.newMessageId, 'Auto-resend must return newMessageId');
  assert(editPanelDeleted.json.warning && editPanelDeleted.json.warning.includes('deleted'), 'Must warn when original message deleted');
  const reloadedPanel = await db.ticketPanels.get(panelId);
  assert.strictEqual(reloadedPanel.messageId, editPanelDeleted.json.liveUpdate.newMessageId, 'DB must persist new messageId after auto-resend');
  assert.strictEqual(reloadedPanel.panelEmbed.title, 'Support V2');
  assert.strictEqual(reloadedPanel.panelEmbed.thumbnailUrl, 'https://example.com/thumb-v2.png');
  assert.strictEqual(reloadedPanel.panelEmbed.footer, 'Footer V2');
  assert.strictEqual(reloadedPanel.supportRoleId, 'role_sup_2');
  assert.strictEqual(reloadedPanel.logChannelId, 'ch_log_2');

  // Cross-guild ownership mismatch must return 404 on PUT
  const wrongGuildPanel = await dispatchHttp(app, 'PUT', `/api/guilds/other_guild_999/tickets/panels/${panelId}`, {
    headers: { cookie: sessionCookie },
    body: { title: 'Hijacked' }
  });
  assert.strictEqual(wrongGuildPanel.status, 404, 'Cross-guild PUT ticket panel must return 404');

  // Deleted message + missing send permissions -> non-blocking warning, DB still saved
  await db.ticketPanels.save(panelId, { channelId: 'ch_panel_1', messageId: 'msg_deleted_fail_send' });
  global.__mockFailSend = true;
  const editPanelPermFail = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/tickets/panels/${panelId}`, {
    headers: { cookie: sessionCookie },
    body: { title: 'Support V2 PermWarn' }
  });
  global.__mockFailSend = false;
  assert.strictEqual(editPanelPermFail.status, 200);
  assert.strictEqual(editPanelPermFail.json.liveUpdate.updated, false);
  assert.strictEqual(editPanelPermFail.json.liveUpdate.messageDeleted, true);
  assert(editPanelPermFail.json.warning && editPanelPermFail.json.warning.includes('auto re-send failed'));

  // Ticket category PUT edit + cross-guild 404
  const createCat = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/tickets/categories`, {
    headers: { cookie: sessionCookie },
    body: { name: 'Billing V1', description: 'Billing help', buttonColor: 'Primary' }
  });
  assert.strictEqual(createCat.status, 200);
  const catId = createCat.json.category.id;
  const editCat = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/tickets/categories/${catId}`, {
    headers: { cookie: sessionCookie },
    body: { name: 'Billing V2', buttonColor: 'Success' }
  });
  assert.strictEqual(editCat.status, 200);
  assert.strictEqual(editCat.json.category.name, 'Billing V2');
  const wrongGuildCat = await dispatchHttp(app, 'PUT', `/api/guilds/other_guild_999/tickets/categories/${catId}`, {
    headers: { cookie: sessionCookie },
    body: { name: 'Bad' }
  });
  assert.strictEqual(wrongGuildCat.status, 404);

  // Now link live message -> edit should succeed in place!
  await db.ticketPanels.save(panelId, { channelId: 'ch_panel_1', messageId: 'msg_live_1' });
  const editPanelLive = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/tickets/panels/${panelId}`, {
    headers: { cookie: sessionCookie },
    body: { title: 'Support V3 Live' }
  });
  assert.strictEqual(editPanelLive.status, 200);
  assert.strictEqual(editPanelLive.json.liveUpdate.updated, true, 'Live ticket panel must edit in place');
  assert(editedPayloads.some(p => p.mid === 'msg_live_1'), 'Gateway edit must have been called for msg_live_1');

  // 3) Application Form PUT edit & live update
  const customAppId = saveCustomApp.json.form.id;
  await db.applicationForms.save(customAppId, { panelChannelId: 'ch_panel_1', panelMessageId: 'msg_app_live' });
  const editAppRes = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/applications/forms/${customAppId}`, {
    headers: { cookie: sessionCookie },
    body: {
      name: 'Builder Team Senior',
      outputMode: 'embed',
      panelEmbed: { title: 'Senior Builder App', description: 'Updated desc', color: '#F59E0B' }
    }
  });
  assert.strictEqual(editAppRes.status, 200);
  assert.strictEqual(editAppRes.json.form.name, 'Builder Team Senior');
  assert.strictEqual(editAppRes.json.liveUpdate.updated, true, 'Live application panel must edit in place');
  assert(editedPayloads.some(p => p.mid === 'msg_app_live' && p.payload.embeds?.length === 1), 'App edit must update embed + components');

  // Switching an already-published form to web mode on Free guild must be blocked (403)
  await db.premiumStatus.setGuildPremium(saGuildId, false);
  const blockedWebEdit = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/applications/forms/${customAppId}`, {
    headers: { cookie: sessionCookie },
    body: { submission_mode: 'web' }
  });
  assert.strictEqual(blockedWebEdit.status, 403, 'Free guild editing published form to web mode must return 403');
  assert.strictEqual(blockedWebEdit.json.requiresPremium, true);

  // Cross-guild PUT application form must return 404
  const wrongGuildApp = await dispatchHttp(app, 'PUT', `/api/guilds/other_guild_999/applications/forms/${customAppId}`, {
    headers: { cookie: sessionCookie },
    body: { name: 'Hijack' }
  });
  assert.strictEqual(wrongGuildApp.status, 404);

  // 4) Welcomer & Logs PUT aliases
  const putWelcomer = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/welcomer`, {
    headers: { cookie: sessionCookie },
    body: { welcomeEnabled: 'true', welcomeChannelId: 'ch_panel_1', welcomeMessage: 'Hey {user}!' }
  });
  assert.strictEqual(putWelcomer.status, 200);
  const putLogs = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/logs`, {
    headers: { cookie: sessionCookie },
    body: { defaultChannelId: 'ch_log_2', events: [{ eventKey: 'message_delete', enabled: true, channelId: 'ch_log_2' }] }
  });
  assert.strictEqual(putLogs.status, 200);

  // 5) Custom Commands PUT (rename + update response)
  await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/custom-commands`, {
    headers: { cookie: sessionCookie },
    body: { trigger: '!old', response: 'Old response' }
  });
  const editCmd = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/custom-commands/${encodeURIComponent('!old')}`, {
    headers: { cookie: sessionCookie },
    body: { trigger: '!new', response: 'Updated response' }
  });
  assert.strictEqual(editCmd.status, 200);
  assert.strictEqual(await db.customCommands.get(saGuildId, '!old'), null, 'Old trigger must be removed after rename');
  assert.strictEqual((await db.customCommands.get(saGuildId, '!new')).response, 'Updated response');

  // 6) Role Menu PUT (live update + persistence)
  await db.guilds.update(saGuildId, {
    reactionRoles: [{
      panelId: 'rr_test_1',
      channelId: 'ch_panel_1',
      messageId: 'msg_rr_live',
      title: 'Old Roles',
      description: 'Pick',
      mode: 'normal',
      roles: [{ label: 'News', roleId: 'role_1' }]
    }]
  });
  const editRr = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/reaction-panels/rr_test_1`, {
    headers: { cookie: sessionCookie },
    body: {
      title: 'Updated Roles',
      description: 'Pick your roles now',
      mode: 'unique',
      roles: [{ label: 'Updates', roleId: 'role_2' }]
    }
  });
  assert.strictEqual(editRr.status, 200);
  assert.strictEqual(editRr.json.panel.title, 'Updated Roles');
  assert.strictEqual(editRr.json.liveUpdate.updated, true);

  // 7) Custom Embed PUT (live update + persistence)
  await db.guilds.update(saGuildId, {
    customEmbeds: [{
      id: 'em_test_1',
      channelId: 'ch_panel_1',
      messageId: 'msg_em_live',
      title: 'Old Announcement',
      description: 'Old body',
      color: '#6366F1',
      thumbnailUrl: '',
      imageUrl: '',
      footerText: 'Old Footer'
    }]
  });
  const editEm = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/custom-embeds/em_test_1`, {
    headers: { cookie: sessionCookie },
    body: { title: 'Updated Announcement', description: 'New body', color: '#10B981', footerText: 'New Footer' }
  });
  assert.strictEqual(editEm.status, 200);
  assert.strictEqual(editEm.json.embed.title, 'Updated Announcement');
  assert.strictEqual(editEm.json.liveUpdate.updated, true);

  // 8) Social Alert PUT edit + Free 3-feed cap on re-enabling paused feed
  await db.premiumStatus.setGuildPremium(saGuildId, false);
  const existingSa = await db.socialAlerts.list(saGuildId);
  for (const a of existingSa) await db.socialAlerts.delete(a.id);
  const saIds = [];
  for (let i = 1; i <= 3; i++) {
    const cr = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts`, {
      headers: { cookie: sessionCookie },
      body: { platform: 'rss', creatorIdentifier: `https://example.com/feed${i}.xml`, targetChannelId: 'ch_panel_1', skipSeed: true }
    });
    saIds.push(cr.json.alert.id);
  }
  const editSa = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/social-alerts/${saIds[0]}`, {
    headers: { cookie: sessionCookie },
    body: {
      creatorName: 'Edited Feed Name',
      customMessage: 'New msg {title}',
      customEmbedColor: '#FF00FF',
      embedConfig: { title: 'Custom {title}', color: '#FF00FF', footerText: 'Feed Footer' }
    }
  });
  assert.strictEqual(editSa.status, 200);
  assert.strictEqual(editSa.json.alert.creatorName, 'Edited Feed Name');
  assert.strictEqual(editSa.json.alert.customMessage, 'New msg {title}');
  assert.strictEqual(editSa.json.alert.customEmbedColor, '', 'Free guild must not persist Premium customEmbedColor');
  assert.strictEqual(editSa.json.alert.embedConfig.title, 'Custom {title}', 'embedConfig.title must persist');
  assert.strictEqual(editSa.json.alert.embedConfig.color, '', 'Free guild must not persist Premium embedConfig.color');
  const wrongGuildSa = await dispatchHttp(app, 'PUT', `/api/guilds/other_guild_999/social-alerts/${saIds[0]}`, {
    headers: { cookie: sessionCookie },
    body: { creatorName: 'Hijack' }
  });
  assert.strictEqual(wrongGuildSa.status, 404);

  // Pause feed 1, add feed 4 (now 3 active), then verify re-enabling feed 1 via PUT is blocked by Free 3-feed cap
  await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/social-alerts/${saIds[0]}`, {
    headers: { cookie: sessionCookie },
    body: { enabled: false }
  });
  const feed4 = await dispatchHttp(app, 'POST', `/api/guilds/${saGuildId}/social-alerts`, {
    headers: { cookie: sessionCookie },
    body: { platform: 'rss', creatorIdentifier: 'https://example.com/feed4.xml', targetChannelId: 'ch_panel_1', skipSeed: true }
  });
  assert.strictEqual(feed4.status, 201);
  const reenableBlocked = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/social-alerts/${saIds[0]}`, {
    headers: { cookie: sessionCookie },
    body: { enabled: true }
  });
  assert.strictEqual(reenableBlocked.status, 403, 'Free guild re-enabling 4th feed must return 403');
  assert.strictEqual(reenableBlocked.json.requiresPremium, true);

  // 9) Premium Branding Overrides (403 on Free, 200 on Premium + extractPremiumOverrides)
  const brandFree = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/branding-overrides`, {
    headers: { cookie: sessionCookie },
    body: { color: '#10B981', footerText: 'Blocked Free' }
  });
  assert.strictEqual(brandFree.status, 403, 'Free guild must get 403 on branding-overrides');
  assert.strictEqual(brandFree.json.requiresPremium, true);

  await db.premiumStatus.setGuildPremium(saGuildId, true);
  const brandPrem = await dispatchHttp(app, 'PUT', `/api/guilds/${saGuildId}/branding-overrides`, {
    headers: { cookie: sessionCookie },
    body: {
      color: '#10B981',
      banner: 'https://example.com/guild-banner.png',
      thumbnail: 'https://example.com/guild-thumb.png',
      footerText: 'Custom Guild Footer',
      footerIcon: 'https://example.com/guild-ficon.png'
    }
  });
  assert.strictEqual(brandPrem.status, 200);
  const reloadedGuild = await db.guilds.get(saGuildId);
  const { createRichEmbed: creEdit } = require('../bot/utils/embedBuilder');
  const guildBrandedEmbed = creEdit({ guildSettings: reloadedGuild, isPremium: true, module: 'Tickets' }).toJSON();
  assert.strictEqual(guildBrandedEmbed.color, 0x10B981);
  assert.strictEqual(guildBrandedEmbed.image.url, 'https://example.com/guild-banner.png');
  assert.strictEqual(guildBrandedEmbed.thumbnail.url, 'https://example.com/guild-thumb.png');
  assert.strictEqual(guildBrandedEmbed.footer.text, 'Custom Guild Footer');
  assert.strictEqual(guildBrandedEmbed.footer.icon_url, 'https://example.com/guild-ficon.png');

  // 10) Verify all edited EJS dashboard pages render 200 with Edit controls
  for (const [routePath, expectedText] of [
    [`/dashboard/${saGuildId}/tickets`, 'edit-panel-btn'],
    [`/dashboard/${saGuildId}/applications`, '>Edit<'],
    [`/dashboard/${saGuildId}/social-alerts`, 'openEditSocialAlert'],
    [`/dashboard/${saGuildId}/custom-commands`, 'edit-cmd-btn'],
    [`/dashboard/${saGuildId}/reaction-roles`, 'Published Role Menus'],
    [`/dashboard/${saGuildId}/embeds`, 'Sent Custom Embeds'],
    [`/dashboard/${saGuildId}/general`, 'Per-Guild Embed Branding Overrides']
  ]) {
    const page = await dispatchHttp(app, 'GET', routePath, { headers: { cookie: sessionCookie } });
    assert.strictEqual(page.status, 200, `GET ${routePath} failed with ${page.status}`);
    assert(page.text.includes(expectedText), `GET ${routePath} missing expected Edit UI token: ${expectedText}`);
  }

  // Restore mocked clients
  editBm.clients.clear();
  for (const [k, v] of savedClientsEdit.entries()) editBm.clients.set(k, v);
}

async function runTests() {
  console.log('--- STARTING OMNIBOTS EXPANDED TEST SUITE ---');

  // 1. Zero-Env Config Engine & Encryption
  console.log('\n[1/7] Testing Zero-Env Engine & AES-256-GCM Encryption...');
  const { encrypt, decrypt, SESSION_SECRET, ENCRYPTION_KEY } = require('../shared/config');
  assert(SESSION_SECRET && SESSION_SECRET.length >= 32, 'SESSION_SECRET must be at least 32 chars');
  assert(ENCRYPTION_KEY && ENCRYPTION_KEY.length >= 32, 'ENCRYPTION_KEY must be at least 32 chars');

  const sampleToken = 'MTEyMjMzNDQ1NS54eXp.dGVzdF90b2tlbl9mb3JfZGlzY29yZA==';
  const encrypted = encrypt(sampleToken);
  assert(encrypted.startsWith('enc_v1:'), 'Encrypted token must start with enc_v1:');
  const decrypted = decrypt(encrypted);
  assert.strictEqual(decrypted, sampleToken, 'Decrypted token must match original token');
  console.log('✅ Zero-Env Config & Encryption: PASSED');

  // 2. Database Multi-Adapter Layer
  console.log('\n[2/7] Testing Database Layer (Admin, ManagedBots, CommandsConfig, Guilds)...');
  const { db } = require('../shared');
  await db.init();

  // Test Admin Creation
  const testUsername = 'testadmin_' + Math.random().toString(36).substring(2, 7);
  const testHash = '$2a$12$e8s3YxM1e4xV7H8p1B.5AOV9h8X3o1n3e9K1s8a7h4u1p2e3r4t5';
  await db.admin.createAdmin(testUsername, testHash);
  const hasAdmin = await db.admin.hasAdmin();
  assert.strictEqual(hasAdmin, true, 'hasAdmin() must return true after admin creation');
  const adminDoc = await db.admin.getAdmin(testUsername);
  assert.strictEqual(adminDoc.username, testUsername.toLowerCase(), 'Admin username must match');

  // Test Commands Config
  const guildId = '123456789012345678';
  await db.commandsConfig.set(guildId, {
    prefix: '?',
    secondaryPrefixes: ['!', '.'],
    allowMentionPrefix: true,
    modules: { moderation: true, economy: false }
  });
  const cmdCfg = await db.commandsConfig.get(guildId);
  assert.strictEqual(cmdCfg.prefix, '?', 'Prefix must be ?');
  assert.strictEqual(cmdCfg.modules.economy, false, 'Economy module must be false');
  console.log('✅ Database Layer: PASSED');

  // 3. CommandContext Dual-Engine
  console.log('\n[3/7] Testing CommandContext Dual-Engine Abstraction...');
  const CommandContext = require('../bot/structures/CommandContext');

  // Mock Slash Interaction
  let repliedContent = '';
  const mockSlash = {
    isChatInputCommand: () => true,
    commandName: 'ban',
    guild: { id: guildId, members: { fetch: async (id) => ({ id, tag: 'target#0001' }) } },
    channel: { id: 'channel_123', name: 'general' },
    user: { id: 'mod_123', tag: 'Mod#0001' },
    member: { id: 'mod_123', permissions: { has: () => true } },
    options: {
      getSubcommand: () => 'add',
      getUser: () => ({ id: 'target_123', tag: 'Target#0001' }),
      getString: (name) => name === 'reason' ? 'Spamming channels' : null,
      getInteger: () => 7
    },
    reply: async (payload) => { repliedContent = payload; return payload; },
    editReply: async (payload) => { repliedContent = payload; return payload; }
  };

  const slashCtx = new CommandContext({ interaction: mockSlash, commandName: 'ban' });
  assert.strictEqual(slashCtx.isSlash, true);
  assert.strictEqual(slashCtx.options.getSubcommand(), 'add');
  const slashUser = slashCtx.options.getUser('target');
  assert.strictEqual(slashUser.id, 'target_123');
  await slashCtx.reply('Banned successfully');
  assert.strictEqual(repliedContent.content, 'Banned successfully');

  // Mock Prefix Message
  let prefixReplied = '';
  const mockMessage = {
    content: '?warn add <@987654321098765432> Inappropriate language',
    author: { id: 'mod_456', tag: 'Moderator#0002', bot: false },
    guild: { id: guildId, members: { cache: new Map(), fetch: async () => null } },
    channel: { id: 'channel_123', name: 'general', send: async (p) => { prefixReplied = p.content; } },
    member: { id: 'mod_456', permissions: { has: () => true } },
    mentions: {
      users: new Map([['987654321098765432', { id: '987654321098765432', tag: 'Offender#9999' }]]),
      channels: new Map(),
      roles: new Map()
    },
    reply: async (payload) => { prefixReplied = payload.content; return payload; }
  };
  mockMessage.mentions.users.first = () => mockMessage.mentions.users.get('987654321098765432');

  const rawArgs = ['add', '<@987654321098765432>', 'Inappropriate', 'language'];
  const prefixCtx = new CommandContext({
    message: mockMessage,
    args: rawArgs,
    prefix: '?',
    commandName: 'warn'
  });
  assert.strictEqual(prefixCtx.isSlash, false);
  assert.strictEqual(prefixCtx.options.getSubcommand(), 'add');
  const prefixUser = prefixCtx.options.getUser('target');
  assert.strictEqual(prefixUser.id, '987654321098765432');
  const reasonText = prefixCtx.options.getString('reason');
  assert.strictEqual(reasonText, 'Inappropriate language');
  console.log('✅ CommandContext Dual-Engine: PASSED');

  // 4. Command Router & Registry
  console.log('\n[4/7] Testing Command Loader & Router...');
  const commandsDir = path.join(__dirname, '..', 'bot', 'commands');
  const allDirs = fs.readdirSync(commandsDir);
  let totalCommandFiles = 0;
  for (const dir of allDirs) {
    const p = path.join(commandsDir, dir);
    if (fs.statSync(p).isDirectory()) {
      const files = fs.readdirSync(p).filter(f => f.endsWith('.js'));
      totalCommandFiles += files.length;
    }
  }
  assert(totalCommandFiles >= 50, `Total commands must be at least 50, found ${totalCommandFiles}`);
  console.log(`✅ Command Registry: Loaded & Verified ${totalCommandFiles} Commands across all modules: PASSED`);

  // 5. Multi-Category Tickets & Staff Applications DB Models
  console.log('\n[5/7] Testing Tickets & Applications Database Models...');
  const testBotId = 'bot_test_123';
  const testGuildId = 'guild_test_456';

  // Ticket Categories & Panels
  const cat1 = await db.ticketCategories.save('cat_general', {
    botId: testBotId,
    guildId: testGuildId,
    name: 'General Support',
    emoji: '🎫',
    description: 'Need help with something?',
    buttonColor: 'Primary',
    modalQuestions: [
      { id: 'q_issue', label: 'What is your issue?', style: 'Paragraph', required: true }
    ]
  });
  assert.strictEqual(cat1.name, 'General Support');
  const cats = await db.ticketCategories.list(testGuildId, testBotId);
  assert(cats.some(c => c.id === 'cat_general'), 'Ticket category list must include cat_general');

  const panel1 = await db.ticketPanels.save('panel_main', {
    botId: testBotId,
    guildId: testGuildId,
    channelId: 'channel_tickets',
    panelEmbed: {
      title: 'Support Center',
      description: 'Need assistance? Open a ticket below.',
      color: '#5865F2'
    },
    selectorStyle: 'buttons',
    categoryIds: ['cat_general']
  });
  assert.strictEqual(panel1.panelEmbed.title, 'Support Center');

  // Ticket creation & close
  const ticket1 = await db.tickets.create({
    ticketId: 'ticket-general-1',
    botId: testBotId,
    guildId: testGuildId,
    channelId: 'ch_ticket_1',
    openerId: 'user_123',
    categoryId: 'cat_general',
    status: 'open',
    answersJson: JSON.stringify({ q_issue: 'My test problem' })
  });
  assert.strictEqual(ticket1.status, 'open');
  await db.tickets.update(ticket1.id, {
    status: 'closed',
    closeReason: 'Resolved by admin',
    closedBy: 'admin_1'
  });
  const closedTicket = await db.tickets.get(ticket1.id);
  assert.strictEqual(closedTicket.status, 'closed');

  // Application Forms & Submissions
  const appForm = await db.applicationForms.save('form_mod', {
    botId: testBotId,
    guildId: testGuildId,
    name: 'Moderator Application',
    description: 'Join our moderation staff',
    isOpen: true,
    questions: [
      { prompt: 'Why do you want to join?', type: 'paragraph' }
    ]
  });
  assert.strictEqual(appForm.name, 'Moderator Application');

  const appSub = await db.applicationSubmissions.create({
    formId: 'form_mod',
    botId: testBotId,
    guildId: testGuildId,
    userId: 'applicant_1',
    answers: [{ question: 'Why do you want to join?', answer: 'I love helping people' }],
    status: 'pending'
  });
  assert.strictEqual(appSub.status, 'pending');
  await db.applicationSubmissions.update(appSub.id, {
    status: 'accepted',
    reviewedBy: 'reviewer_1',
    reviewNote: 'Great answers!'
  });
  const reviewedSub = await db.applicationSubmissions.get(appSub.id);
  assert.strictEqual(reviewedSub.status, 'accepted');
  console.log('✅ Tickets & Applications DB Architecture: PASSED');

  // 6. Dynamic Invite Picture Card Generator
  console.log('\n[6/7] Testing Dynamic Invite Picture Card Generator (Pure-JS / Hostinger-Safe)...');
  const { generateInviteCard } = require('../bot/utils/inviteCard');
  const cardBuffer = await generateInviteCard({
    joiningUser: { username: 'NewUser', tag: 'NewUser#1234', avatarURL: () => null },
    inviterUser: { username: 'InviterPro', tag: 'InviterPro#9999', avatarURL: () => null },
    inviterTotal: 42,
    memberCount: 1337,
    guildName: 'OmniBots HQ',
    accentColor: '#5865F2',
    gradientStart: '#0B0E14',
    gradientEnd: '#131823'
  });
  assert(Buffer.isBuffer(cardBuffer), 'Card result must be a Buffer');
  assert(cardBuffer.length > 500, `Card buffer must contain image data, received ${cardBuffer.length} bytes`);
  console.log(`✅ Dynamic Invite Picture Card: Generated valid image buffer (${cardBuffer.length} bytes): PASSED`);

  // 7. Express Dashboard Server & Public Legal Routes
  console.log('\n[7/7] Testing Express Dashboard Server & Public Routes (/health, /privacy, /terms)...');
  process.env.PORT = '0';
  process.env.RUN_BOT_WORKER = 'false';
  const { app, server } = require('../dashboard/server');
  if (server && typeof server.unref === 'function') server.unref();

  function testRoute(targetPath) {
    return new Promise((resolve) => {
      const req = new http.IncomingMessage();
      req.method = 'GET';
      req.url = targetPath;
      req.headers = { host: 'localhost' };
      req.socket = { encrypted: false, remoteAddress: '127.0.0.1' };
      req.connection = req.socket;

      const res = new http.ServerResponse(req);
      let output = '';
      res.write = (chunk) => { output += chunk; return true; };
      res.end = (chunk) => {
        if (chunk) output += chunk;
        resolve({ statusCode: res.statusCode, body: output });
      };
      app.handle(req, res);
    });
  }

  // Test /health endpoint
  const healthRes = await testRoute('/health');
  assert.strictEqual(healthRes.statusCode, 200, 'Health endpoint must return 200');
  assert(healthRes.body.includes('"status":"ok"'), 'Health response must contain status ok');

  // Test /privacy public endpoint
  const privacyRes = await testRoute('/privacy');
  assert.strictEqual(privacyRes.statusCode, 200, 'Privacy endpoint must return 200');
  assert(privacyRes.body.includes('OmniBots'), 'Privacy policy must feature OmniBots');
  assert(!privacyRes.body.includes('Antigravity Bot'), 'Privacy policy must not contain Antigravity Bot');

  // Test /terms public endpoint
  const termsRes = await testRoute('/terms');
  assert.strictEqual(termsRes.statusCode, 200, 'Terms endpoint must return 200');
  assert(termsRes.body.includes('OmniBots'), 'Terms of Service must feature OmniBots');
  assert(!termsRes.body.includes('Antigravity Bot'), 'Terms of Service must not contain Antigravity Bot');

  console.log('✅ Express Dashboard Server & Public Legal Routes: PASSED');

  // 8. Discord OAuth2 Config (Bot Client ID & Secret Linking) & SVG Branding
  console.log('\n[8/8] Testing Discord OAuth2 Engine & Clean SVG Assets (Logo + Favicon)...');
  
  // Test OAuth config save and encrypted secret retrieval
  const testClientId = '998877665544332211';
  const testClientSecret = 'super_secret_discord_oauth_key_12345';
  await db.oauthConfig.set({
    clientId: testClientId,
    clientSecret: testClientSecret,
    redirectUri: 'https://omnibots.app/auth/discord/callback'
  });

  const oauthCfg = await db.oauthConfig.get();
  assert.strictEqual(oauthCfg.clientId, testClientId, 'OAuth clientId must match');
  assert.strictEqual(oauthCfg.clientSecret, testClientSecret, 'Decrypted OAuth secret must match original');
  assert.strictEqual(oauthCfg.hasSecret, true, 'hasSecret must be true');
  assert.strictEqual(oauthCfg.isConfigured, true, 'isConfigured must be true');

  // Test SVG Logo & Favicon Assets
  const logoPath = path.join(__dirname, '..', 'dashboard', 'public', 'images', 'logo.svg');
  const faviconPath = path.join(__dirname, '..', 'dashboard', 'public', 'favicon.svg');
  assert(fs.existsSync(logoPath), 'logo.svg must exist');
  assert(fs.existsSync(faviconPath), 'favicon.svg must exist');

  const logoContent = fs.readFileSync(logoPath, 'utf8');
  const faviconContent = fs.readFileSync(faviconPath, 'utf8');
  assert(logoContent.includes('<svg'), 'logo.svg must be a valid SVG');
  assert(logoContent.includes('Omni') && logoContent.includes('Bots'), 'logo.svg must contain OmniBots wordmark');
  assert(faviconContent.includes('<svg') && faviconContent.includes('viewBox="0 0 32 32"'), 'favicon.svg must have 32x32 viewBox');
  console.log('✅ Discord OAuth2 Engine & Clean SVG Assets: PASSED');

  // 9. BigInt Serialization, Database Backup/Restore & Release Packaging
  console.log('\n[9/9] Testing BigInt JSON Safety, DB Backup/Restore & Distribution Archives...');
  
  // Test BigInt serialization
  const bigIntObj = { id: 1234567890123456789n, permissions: 8n };
  const bigIntJson = JSON.stringify(bigIntObj);
  assert(bigIntJson.includes('"1234567890123456789"'), 'BigInt must serialize to string without throwing');

  // Test Database Backup Export & Import
  const exportedBackup = await db.backup.exportData();
  assert(exportedBackup.data && typeof exportedBackup.data === 'object', 'Export must contain data object');
  assert.strictEqual(exportedBackup.version, '2.0.0');

  const importResult = await db.backup.importData(exportedBackup);
  assert.strictEqual(importResult.success, true, 'Import must report success');

  // Test Distribution Archives
  const zipDistPath = path.join(__dirname, '..', 'omnibots.zip');
  const tarDistPath = path.join(__dirname, '..', 'omnibots.tar.gz');
  assert(fs.existsSync(zipDistPath), 'omnibots.zip must exist');
  assert(fs.existsSync(tarDistPath), 'omnibots.tar.gz must exist');
  assert(fs.statSync(zipDistPath).size > 10000, 'omnibots.zip must have content');
  assert(fs.statSync(tarDistPath).size > 10000, 'omnibots.tar.gz must have content');
  console.log('✅ BigInt Safety, DB Backup/Restore & Distribution Archives: PASSED');

  // 10. Welcome & Farewell DM Engine + Silent Error 50007 Trapping
  console.log('\n[10/13] Testing Welcome & Farewell DM Helper + 50007 Blocked DM Counter...');
  const { buildGreetingDmPayload, sendMemberGreetingDM } = require('../bot/utils/dmHelper');
  const dmGuildId = 'guild_dm_test_1';
  await db.guilds.update(dmGuildId, {
    welcome: {
      enabled: true,
      dmEnabled: true,
      dmType: 'embed',
      dmText: 'Hi {user.name}',
      dmEmbed: {
        title: 'Welcome {user.name}',
        description: 'Hello {user.tag} in {server.name} (#{member.count})',
        color: '#6366F1',
        footer: 'Test Footer',
        buttons: [{ label: 'Docs', url: 'https://example.com/docs' }]
      },
      dmBlockedCount: 0
    },
    farewell: {
      enabled: true,
      dmEnabled: true,
      dmType: 'text',
      dmText: 'Goodbye {user.name} from {server.name}',
      dmBlockedCount: 0
    }
  });

  const dmSettings = await db.guilds.get(dmGuildId);
  const mockMemberClosedDm = {
    id: 'user_dm_closed_1',
    user: { id: 'user_dm_closed_1', username: 'AlexDev', tag: 'AlexDev#0001', bot: false },
    guild: { id: dmGuildId, name: 'Engineering HQ', memberCount: 420, iconURL: () => null },
    send: async () => {
      const err = new Error('Cannot send messages to this user');
      err.code = 50007;
      throw err;
    }
  };

  const builtPayload = buildGreetingDmPayload(dmSettings.welcome, mockMemberClosedDm);
  assert(builtPayload && builtPayload.embeds && builtPayload.embeds.length === 1, 'Custom DM embed payload must build cleanly');
  assert(builtPayload.components && builtPayload.components.length === 1, 'DM quick-link button row must be attached');

  const dmRes = await sendMemberGreetingDM(mockMemberClosedDm, dmSettings, 'welcome');
  assert.strictEqual(dmRes.blocked, true, 'Closed DM error 50007 must be caught cleanly');
  const afterDmSettings = await db.guilds.get(dmGuildId);
  assert.strictEqual(afterDmSettings.welcome.dmBlockedCount, 1, 'dmBlockedCount must increment after 50007');
  assert.strictEqual(afterDmSettings.dm_blocked_count, 1, 'dm_blocked_count must reflect blocked DMs');
  console.log('Welcome & Farewell DMs + Error 50007 Trapping: PASSED');

  // 11. Essential Staff Management (Hierarchy, LOA, Shifts, /staff command)
  console.log('\n[11/13] Testing Essential Staff Management (LOA, Shifts, Roster, Expiry)...');
  const staffGuildId = 'guild_staff_test_1';
  await db.staffConfig.set(staffGuildId, {
    enabled: true,
    onLeaveRoleId: 'role_on_leave',
    logChannelId: '',
    hierarchy: [
      { id: 'trial', name: 'Trial Mod', order: 1, roleId: 'role_trial' },
      { id: 'mod', name: 'Moderator', order: 2, roleId: 'role_mod' }
    ]
  });
  const staffCmd = require('../bot/commands/staff/staff');
  const promoteCmd = require('../bot/commands/staff/promote');
  const demoteCmd = require('../bot/commands/staff/demote');
  const stafflistCmd = require('../bot/commands/staff/stafflist');
  assert.strictEqual(staffCmd.data.name, 'staff', 'Staff command must register under /staff');
  assert.strictEqual(promoteCmd.data.name, 'promote', 'Promote command must register under /promote');
  assert.strictEqual(demoteCmd.data.name, 'demote', 'Demote command must register under /demote');
  assert.strictEqual(stafflistCmd.data.name, 'stafflist', 'Stafflist command must register under /stafflist');

  // Test staffHierarchy + changeStaffHierarchyRank + role hierarchy position guard
  await db.staffConfig.set(staffGuildId, { enabled: true, staffRoleId: 'role_base_staff', onLeaveRoleId: 'role_on_leave' });
  await db.staffHierarchy.replaceAll(staffGuildId, [
    { id: 't_head', roleId: 'role_head', rankTitle: 'Head Admin', hierarchyLevel: 1 },
    { id: 't_mod', roleId: 'role_mod', rankTitle: 'Moderator', hierarchyLevel: 2 },
    { id: 't_trial', roleId: 'role_trial', rankTitle: 'Trial Staff', hierarchyLevel: 3 }
  ]);
  const { changeStaffHierarchyRank } = require('../bot/utils/staffManager');
  const promoRoles = new Set(['role_trial']);
  const promoMockMember = {
    id: 'staff_user_promo',
    user: { id: 'staff_user_promo', tag: 'PromoUser#0001' },
    roles: {
      cache: { has: (id) => promoRoles.has(id) },
      add: async (id) => promoRoles.add(id),
      remove: async (id) => promoRoles.delete(id)
    }
  };
  const promoMockGuild = {
    id: staffGuildId,
    name: 'Staff Guild',
    roles: {
      cache: new Map([
        ['role_base_staff', { id: 'role_base_staff', name: 'Staff', position: 2 }],
        ['role_trial', { id: 'role_trial', name: 'Trial Staff', position: 3 }],
        ['role_mod', { id: 'role_mod', name: 'Moderator', position: 4 }],
        ['role_head', { id: 'role_head', name: 'Head Admin', position: 15 }] // Higher than bot top role position 10
      ])
    },
    channels: { cache: new Map() },
    members: { me: { roles: { highest: { position: 10 } } } }
  };

  const promoOk = await changeStaffHierarchyRank({
    guild: promoMockGuild,
    actorUser: { id: 'admin_1', tag: 'Admin#0001' },
    targetMember: promoMockMember,
    direction: 'promote',
    reason: 'Great work'
  });
  assert.strictEqual(promoOk.ok, true);
  assert(promoRoles.has('role_mod') && !promoRoles.has('role_trial'), 'Promote must move Trial Staff -> Moderator');
  assert(promoRoles.has('role_base_staff'), 'Promote must also grant Base Staff Role if absent');

  const promoBlocked = await changeStaffHierarchyRank({
    guild: promoMockGuild,
    actorUser: { id: 'admin_1', tag: 'Admin#0001' },
    targetMember: promoMockMember,
    direction: 'promote',
    reason: 'Attempt above bot role'
  });
  assert.strictEqual(promoBlocked.ok, false, 'Promote must refuse modifying a role at/above bot highest role position');

  const leaveReq = await db.staffLeaves.create({
    guildId: staffGuildId,
    userId: 'staff_user_1',
    userTag: 'ModUser#0001',
    durationStr: '3d',
    durationMs: 3 * 86400000,
    reason: 'Family travel'
  });
  assert.strictEqual(leaveReq.status, 'pending');

  const { reviewLeaveRequest, processExpiredLeaves } = require('../bot/utils/staffManager');
  const assignedRoles = [];
  const removedRoles = [];
  const mockStaffMember = {
    id: 'staff_user_1',
    roles: {
      cache: new Map([['role_on_leave', { id: 'role_on_leave' }]]),
      add: async (role) => assignedRoles.push(role.id || role),
      remove: async (role) => removedRoles.push(role.id || role)
    }
  };
  mockStaffMember.roles.cache.has = (id) => id === 'role_on_leave';
  const mockStaffGuild = {
    id: staffGuildId,
    name: 'Staff Guild',
    roles: { cache: new Map([['role_on_leave', { id: 'role_on_leave', name: 'On Leave' }]]) },
    channels: { cache: new Map() },
    members: { fetch: async () => mockStaffMember }
  };

  const approvedRes = await reviewLeaveRequest({
    guild: mockStaffGuild,
    leaveId: leaveReq.id,
    decision: 'approved',
    actorId: 'admin_1',
    actorTag: 'Admin#0001'
  });
  assert.strictEqual(approvedRes.ok, true);
  assert.strictEqual(approvedRes.leave.status, 'approved');
  assert(assignedRoles.includes('role_on_leave'), 'On Leave Discord role must be assigned on LOA approval');

  // Force expiration timestamp in past and run cleanup worker
  await db.staffLeaves.update(leaveReq.id, { expiresAt: Date.now() - 1000 });
  await processExpiredLeaves({ guilds: { cache: new Map([[staffGuildId, mockStaffGuild]]) }, user: { id: 'bot', tag: 'OmniBots' } });
  const expiredLeave = await db.staffLeaves.get(leaveReq.id);
  assert.strictEqual(expiredLeave.status, 'expired', 'Expired LOA must transition to expired state');
  assert(removedRoles.includes('role_on_leave'), 'On Leave role must be removed automatically on LOA expiry');

  // Shift start & end
  const shiftStart = await db.staffShifts.start(staffGuildId, 'staff_user_1', 'ModUser#0001');
  assert.strictEqual(shiftStart.alreadyActive, false);
  const shiftEnd = await db.staffShifts.end(staffGuildId, 'staff_user_1');
  assert.strictEqual(shiftEnd.status, 'completed');
  console.log('Essential Staff Management & LOA Expiry: PASSED');

  // 12. Silent Probation Gate
  console.log('\n[12/13] Testing Silent Probation Gate (Held Links, @everyone, Multi-Channel Burst)...');
  const probGuildId = 'guild_prob_test_1';
  await db.probationConfig.set(probGuildId, {
    enabled: true,
    messageThreshold: 5,
    durationHours: 24,
    holdLinks: true,
    holdEveryone: true,
    antiRaidBurst: true
  });

  const { checkProbationMessage } = require('../bot/utils/probationGate');
  let deletedCount = 0;
  let timedOut = false;
  const mockProbMember = {
    id: 'new_join_1',
    joinedTimestamp: Date.now() - 60000,
    moderatable: true,
    permissions: { has: () => false },
    roles: { cache: new Map(), add: async () => {}, remove: async () => {} },
    timeout: async () => { timedOut = true; }
  };
  const mockProbGuild = {
    id: probGuildId,
    roles: { cache: new Map() },
    channels: { cache: new Map() }
  };

  // Test external link held silently
  const heldLink = await checkProbationMessage({
    guild: mockProbGuild,
    author: { id: 'new_join_1', tag: 'Newcomer#1001', bot: false },
    member: mockProbMember,
    channel: { id: 'ch_1', name: 'general' },
    content: 'Check out https://example.com right now',
    mentions: { everyone: false },
    deletable: true,
    delete: async () => { deletedCount++; }
  });
  assert.strictEqual(heldLink, true, 'External link from probation member must be held');
  assert.strictEqual(deletedCount, 1, 'Held link message must be silently removed');

  // Test rapid multi-channel spam auto-quarantine across 3 channels
  for (const chId of ['ch_a', 'ch_b', 'ch_c']) {
    await checkProbationMessage({
      guild: mockProbGuild,
      author: { id: 'new_join_1', tag: 'Newcomer#1001', bot: false },
      member: mockProbMember,
      channel: { id: chId, name: chId },
      content: 'hello fast message',
      mentions: { everyone: false },
      deletable: true,
      delete: async () => { deletedCount++; }
    });
  }
  assert.strictEqual(timedOut, true, 'Rapid multi-channel spam during probation must auto-quarantine');
  const qItems = await db.probationQueue.list(probGuildId);
  assert(qItems.length >= 2, 'Probation review queue must record held attempt and multi-channel quarantine');
  console.log('Silent Probation Gate: PASSED');

  // 13. Dynamic Theme Engine (/css/theme.css), Zero-Emoji Enforcement & Aim Setu Previews
  console.log('\n[13/14] Verifying Theme Engine Tokens (/css/theme.css), Zero-Emoji Rule & Aim Setu Previews...');
  const themeCss = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'css', 'theme.css'), 'utf8');
  const customCss = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'css', 'custom.css'), 'utf8');
  assert(themeCss.includes('--bg-canvas: #090A0F'), 'Theme engine must define Obsidian dark --bg-canvas: #090A0F');
  assert(themeCss.includes('--bg-canvas: #FAFAFC'), 'Theme engine must define Crisp light --bg-canvas: #FAFAFC');
  assert(themeCss.includes('--bg-surface:') && themeCss.includes('--bg-elevated:'), 'Theme engine must define surface & elevated tokens');
  assert(themeCss.includes('--border-subtle:') && themeCss.includes('--accent-soft:'), 'Theme engine must define subtle border & accent-soft tokens');
  assert(themeCss.includes('html[data-theme="light"]'), 'Theme engine must support Light theme overrides');
  assert(customCss.includes('.status-ring-online') && customCss.includes('.aimsetu-callout'), 'Component CSS must define animated status ring and Aim Setu callout card');

  const { PREMIUM_PREVIEW_LIST, PREMIUM_PREVIEWS } = require('../shared/utils/premiumPreviews');
  assert.strictEqual(PREMIUM_PREVIEW_LIST.length, 6, 'Must define all 6 locked Premium Preview modules including AI Assistant');
  assert(PREMIUM_PREVIEWS['ai-assistant'] && PREMIUM_PREVIEWS['ai-assistant'].badge === 'Soon', 'ai-assistant must be listed as Soon in Premium Previews');
  assert(!fs.existsSync(path.join(__dirname, '..', 'bot', 'commands', 'general', 'ask.js')), '/ask command must be removed from open-source commands');
  assert(!fs.existsSync(path.join(__dirname, '..', 'bot', 'commands', 'general', 'summarize.js')), '/summarize command must not exist');

  const pkgJsonText = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
  const pkgLockText = fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8');
  for (const bannedDep of ['lavalink-client', 'play-dl', '@discordjs/voice', 'libsodium-wrappers', 'ffmpeg-static', '@google/genai']) {
    assert(!pkgJsonText.includes(bannedDep), `package.json must not include ${bannedDep}`);
    assert(!pkgLockText.includes(bannedDep), `package-lock.json must not include ${bannedDep}`);
  }

  const sidebarEjs = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'views', 'partials', 'sidebar.ejs'), 'utf8');
  assert(sidebarEjs.includes('https://bot.aimsetu.com'), 'Sidebar must include Aim Setu link');
  assert(sidebarEjs.includes('href="/premium"') && sidebarEjs.includes('AI Assistant') && sidebarEjs.includes('>Soon<'), 'Sidebar must link to /premium and list AI Assistant with Soon badge');
  assert(sidebarEjs.includes('Voice Music') && sidebarEjs.includes('data-lucide="music"'), 'Sidebar must show Voice Music with Lucide music icon and Soon badge');

  // Scan dashboard/ for any forbidden emoji icons
  const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}⚠✓✖✕⟳✨🎫💳🚨🎉👋⭐🪙🚀🤖🛡️📥📤🔒🔓🚪⛔👑💎🔥⚡📦💾💬📢🔔🔍✅❌➖➕⏳🎭🏆👥📨🔗❓✏️🔊🟡🔵🟢🔴👍👎🥇🥈🥉]/gu;
  function scanNoEmojis(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scanNoEmojis(full);
      else if (/\.(ejs|js|css|svg)$/.test(entry.name)) {
        const m = fs.readFileSync(full, 'utf8').match(emojiRegex);
        assert(!m, `Forbidden emoji(s) [${m ? m.join(' ') : ''}] found in ${full}`);
      }
    }
  }
  scanNoEmojis(path.join(__dirname, '..', 'dashboard'));
  console.log('Linear/Vercel UI Tokens, Zero-Emoji Check & Aim Setu Previews: PASSED');

  // 14. First-Time Setup Wizard (/setup), Setup Lock (403), SQLite Auth & Account Settings
  console.log('\n[14/14] Testing First-Time Setup Wizard, Route Guard, SQLite Auth & Settings...');
  const isolatedSetupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnibots-setup-e2e-'));
  try {
    execFileSync(process.execPath, [__filename, '--setup-isolated'], {
      env: { ...process.env, DATA_DIR: isolatedSetupDir, DB_DRIVER: '' },
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(isolatedSetupDir, { recursive: true, force: true });
  }
  console.log('First-Time Setup Wizard, Setup Lock (403) & Account Settings: PASSED');

  // 15. Multi-Platform Social Post & Live Stream Notifications (YouTube, Twitch, Kick, RSS)
  console.log('\n[15/15] Testing Social Post & Live Stream Notifications Module...');
  const socialAlertsMod = require('../modules/socialAlerts');
  const sampleYtXml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
      <title>OmniCreator</title>
      <entry>
        <id>yt:video:dQw4w9WgXcQ</id>
        <yt:videoId>dQw4w9WgXcQ</yt:videoId>
        <title>Launching OmniBots v4 &amp; Social Alerts</title>
        <link rel="alternate" href="https://www.youtube.com/watch?v=dQw4w9WgXcQ"/>
        <author><name>OmniCreator</name></author>
        <published>2026-12-01T12:00:00+00:00</published>
        <media:group><media:description>Automated updates without quota limits.</media:description></media:group>
      </entry>
    </feed>`;
  const ytParsed = socialAlertsMod.parseYouTubeFeedXml(sampleYtXml);
  assert.strictEqual(ytParsed.item.itemId, 'dQw4w9WgXcQ');
  assert.strictEqual(ytParsed.item.title, 'Launching OmniBots v4 & Social Alerts');
  assert.strictEqual(ytParsed.item.thumbnailUrl, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg');

  const sampleRssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <title>Engineering Changelog</title>
        <item>
          <guid>post-2026-12</guid>
          <title><![CDATA[Release 4.2 Notes]]></title>
          <link>https://example.com/changelog/4-2</link>
          <description><![CDATA[<p>Zero dependency social polling is live.</p>]]></description>
          <media:thumbnail url="https://example.com/thumb.png" />
        </item>
      </channel>
    </rss>`;
  const rssParsed = socialAlertsMod.parseRssOrAtomXml(sampleRssXml, 'https://example.com/rss');
  assert.strictEqual(rssParsed.item.itemId, 'post-2026-12');
  assert.strictEqual(rssParsed.item.title, 'Release 4.2 Notes');
  assert.strictEqual(rssParsed.item.thumbnailUrl, 'https://example.com/thumb.png');

  const builtYt = socialAlertsMod.buildSocialAlertPayload(
    {
      guildId: 'g_social_unit',
      platform: 'twitch',
      creatorIdentifier: 'shroud',
      creatorName: 'Shroud',
      pingRoleId: '987654321098765432',
      customMessage: '{creator} started streaming "{title}" on {platform}: {url}',
      customEmbedColor: '#10B981',
      customBrandTitle: 'Custom VIP Header'
    },
    {
      itemId: 'stream_99',
      title: 'Ranked Grind',
      url: 'https://www.twitch.tv/shroud',
      author: 'Shroud',
      category: 'Valorant',
      isLive: true,
      thumbnailUrl: 'https://example.com/stream.jpg',
      publishedAt: new Date().toISOString()
    },
    { isPremium: false }
  );
  assert(builtYt.content.includes('<@&987654321098765432>'), 'Payload content must include selected role mention');
  assert(builtYt.content.includes('Shroud started streaming "Ranked Grind" on Twitch: https://www.twitch.tv/shroud'), 'Payload must interpolate variables cleanly');
  const ytJsonEmbed = builtYt.embeds[0].toJSON();
  assert.strictEqual(ytJsonEmbed.color, 0x9146FF, 'Free tier must use standard Twitch purple accent #9146FF');
  const btnJson = builtYt.components[0].toJSON();
  assert.strictEqual(btnJson.components[0].label, 'Watch Now');
  assert.strictEqual(btnJson.components[0].url, 'https://www.twitch.tv/shroud');

  const builtPremium = socialAlertsMod.buildSocialAlertPayload(
    {
      guildId: 'g_social_unit',
      platform: 'twitch',
      creatorIdentifier: 'shroud',
      creatorName: 'Shroud',
      customEmbedColor: '#10B981',
      customBrandTitle: 'Custom VIP Header'
    },
    {
      itemId: 'stream_99',
      title: 'Ranked Grind',
      url: 'https://www.twitch.tv/shroud',
      author: 'Shroud'
    },
    { isPremium: true }
  );
  assert.strictEqual(builtPremium.embeds[0].toJSON().color, 0x10B981, 'Premium tier must honor customEmbedColor');
  assert.strictEqual(builtPremium.embeds[0].toJSON().author.name, 'Custom VIP Header', 'Premium tier must honor customBrandTitle');

  // Verify DB socialAlerts CRUD directly
  const unitAlert = await db.socialAlerts.create({
    guildId: 'g_social_unit',
    platform: 'kick',
    creatorIdentifier: 'xqc',
    creatorName: 'xQc',
    targetChannelId: '1122334455',
    lastItemId: 'kick_seed_1',
    isLive: false,
    enabled: true
  });
  assert.strictEqual(unitAlert.platform, 'kick');
  assert.strictEqual(await db.socialAlerts.countEnabled('g_social_unit'), 1);
  await db.socialAlerts.update(unitAlert.id, { isLive: true, lastItemId: 'kick_seed_2' });
  const updatedUnitAlert = await db.socialAlerts.get(unitAlert.id);
  assert.strictEqual(updatedUnitAlert.isLive, true);
  assert.strictEqual(updatedUnitAlert.lastItemId, 'kick_seed_2');
  await db.socialAlerts.delete(unitAlert.id);
  assert.strictEqual(await db.socialAlerts.countEnabled('g_social_unit'), 0);
  console.log('Social Post & Live Stream Notifications: PASSED');

  // 16. Granular Audit Logs, Welcome/Farewell Fix, Custom Applications & Display Card
  console.log('\n[16/16] Testing Granular Audit Logs, Welcome/Farewell, Custom Apps & Display Card...');
  const eventLogger = require('../modules/eventLogger');
  const welcomeMod = require('../modules/welcome');
  const displayCardMod = require('../modules/displayCard');
  const { PermissionsBitField } = require('discord.js');

  const expectedLogKeys = [
    'message_delete', 'message_edit', 'message_bulk_delete',
    'member_join', 'member_leave', 'member_nickname', 'member_role_add', 'member_role_remove',
    'member_ban', 'member_unban', 'member_timeout',
    'voice_join', 'voice_leave', 'voice_move', 'voice_mute_deafen',
    'channel_create', 'channel_delete', 'channel_update',
    'role_create', 'role_delete', 'role_update', 'server_update',
    'mod_kick', 'mod_warn', 'command_usage', 'form_application_event'
  ];
  assert.strictEqual(eventLogger.LOG_EVENT_KEYS.length, 27, 'Must define exactly 27 granular log events (incl. autorole_assign)');
  for (const key of expectedLogKeys) {
    assert(eventLogger.LOG_EVENT_KEYS.includes(key), `Missing log event key: ${key}`);
  }

  // Test db.logConfigs CRUD
  const logGuildId = 'g_logs_unit_' + Math.random().toString(36).slice(2, 6);
  await db.logConfigs.upsert(logGuildId, 'message_delete', { enabled: true, channelId: 'ch_101' });
  const listedLogs = await db.logConfigs.list(logGuildId);
  assert(listedLogs.some(r => r.eventKey === 'message_delete' && r.enabled === true && r.channelId === 'ch_101'));
  const logMap = await db.logConfigs.getMap(logGuildId);
  assert.strictEqual(logMap.message_delete.channelId, 'ch_101');
  await db.logConfigs.applyDefaultChannel(logGuildId, 'ch_default_999', eventLogger.LOG_EVENT_KEYS);
  const afterApplyMap = await db.logConfigs.getMap(logGuildId);
  assert.strictEqual(afterApplyMap.voice_move.channelId, 'ch_default_999');

  // Test isLogIgnored filters
  const ignSettings = { logging: { ignoredChannels: ['ch_muted'], ignoredRoles: ['r_ignored'] } };
  assert.strictEqual(eventLogger.isLogIgnored({ guildSettings: ignSettings, channelId: 'ch_muted' }), true);
  assert.strictEqual(eventLogger.isLogIgnored({ guildSettings: ignSettings, channelId: 'ch_ok' }), false);
  assert.strictEqual(
    eventLogger.isLogIgnored({
      guildSettings: ignSettings,
      member: { roles: { cache: { has: (id) => id === 'r_ignored' } } }
    }),
    true
  );

  // Test buildLogEmbed applies inline template
  const builtLog = eventLogger.buildLogEmbed({
    eventKey: 'message_delete',
    guild: { name: 'Alpha Guild' },
    title: 'Message Deleted',
    description: 'Body content',
    template: {
      authorName: 'Audit • {server}',
      thumbnailUrl: 'https://example.com/thumb.png',
      imageUrl: 'https://example.com/bottom.png',
      footerText: 'Log Footer {event_key}',
      color: '#10B981',
      fields: [{ name: 'Extra', value: '{server}', inline: true }]
    }
  });
  const logJson = builtLog.toJSON();
  assert.strictEqual(logJson.author.name, 'Audit • Alpha Guild');
  assert.strictEqual(logJson.thumbnail.url, 'https://example.com/thumb.png');
  assert.strictEqual(logJson.image.url, 'https://example.com/bottom.png');
  assert.strictEqual(logJson.footer.text, 'Log Footer message_delete');
  assert.strictEqual(logJson.color, 0x10B981);
  assert(logJson.fields.some(f => f.name === 'Extra' && f.value === 'Alpha Guild'));

  // Test welcome variable interpolation
  const interpolated = welcomeMod.interpolateGreetingVars(
    'Hi {user} ({username}) in {server} #{memberCount} img={user_avatar}',
    {
      userId: '123',
      username: 'Alex',
      serverName: 'OmniTest',
      memberCount: 42,
      userAvatar: 'https://example.com/a.png'
    }
  );
  assert.strictEqual(interpolated, 'Hi <@123> (Alex) in OmniTest #42 img=https://example.com/a.png');

  // Test resolveTargetChannel fetch fallback
  let fetchCalled = false;
  const fakeGuild = {
    id: 'g_fetch',
    channels: {
      cache: { get: () => null },
      fetch: async (id) => {
        fetchCalled = true;
        return { id, name: 'welcome', isTextBased: () => true };
      }
    }
  };
  const fetchedCh = await welcomeMod.resolveTargetChannel(fakeGuild, 'ch_fetched');
  assert.strictEqual(fetchCalled, true, 'resolveTargetChannel must fall back to guild.channels.fetch');
  assert.strictEqual(fetchedCh.id, 'ch_fetched');

  // Test checkChannelPermissions detection
  const permCheck = welcomeMod.checkChannelPermissions(
    {
      id: 'ch_p',
      name: 'restricted',
      permissionsFor: () => ({
        has: (flag) => flag === PermissionsBitField.Flags.SendMessages
      })
    },
    { id: 'g_p', name: 'TestGuild', members: { me: {} } },
    { needsEmbed: true, needsAttach: true }
  );
  assert.strictEqual(permCheck.ok, false);
  assert(permCheck.missing.includes('EmbedLinks'));
  assert(permCheck.missing.includes('AttachFiles'));

  // Test displayCard renderer (PNG or SVG fallback)
  const card = await displayCardMod.generateDisplayCard({
    title: 'Welcome Card',
    description: 'Clean generated card for OmniBots tests.',
    serverName: 'OmniTest',
    statusLabel: 'OPEN',
    footerText: 'Member #42',
    accentColor: '#6366F1'
  });
  assert(Buffer.isBuffer(card.buffer) && card.buffer.length > 50, 'Display card must return non-empty Buffer');
  assert(['canvas', 'svg-fallback'].includes(card.renderer), `Unexpected renderer: ${card.renderer}`);

  // Test all 3 welcome payload output modes
  const greetCtx = {
    userId: '123',
    username: 'Alex',
    userTag: 'Alex#0001',
    serverName: 'OmniTest',
    memberCount: 42,
    userAvatar: 'https://example.com/a.png',
    serverIconUrl: ''
  };
  const pText = await welcomeMod.buildGreetingPayload({
    type: 'welcome',
    cfg: { outputMode: 'plain_text', message: 'Hi {username} #{memberCount}' },
    ctx: greetCtx
  });
  assert.strictEqual(pText.mode, 'plain_text');
  assert.strictEqual(pText.payload.content, 'Hi Alex #42');

  const pEmbed = await welcomeMod.buildGreetingPayload({
    type: 'welcome',
    cfg: {
      outputMode: 'embed',
      embed: { title: 'Welcome {username}', imageUrl: 'https://example.com/banner.png', color: '#10B981' }
    },
    ctx: greetCtx
  });
  assert.strictEqual(pEmbed.mode, 'embed');
  assert.strictEqual(pEmbed.payload.embeds[0].toJSON().image.url, 'https://example.com/banner.png');

  const pCard = await welcomeMod.buildGreetingPayload({
    type: 'welcome',
    cfg: { outputMode: 'display_card', message: 'Welcome {username}' },
    ctx: greetCtx
  });
  assert.strictEqual(pCard.mode, 'display_card');
  assert(Array.isArray(pCard.payload.files) && pCard.payload.files.length === 1);

  console.log('Granular Audit Logs, Welcome/Farewell, Custom Apps & Display Card: PASSED');

  // 17. Multi-Client Guild Membership Check & Cold-Start Connecting State
  console.log('\n[17/17] Testing Multi-Client Guild Membership Check & Cold-Start State...');
  const { GatewayIntentBits } = require('discord.js');
  const { botManager: bmTest } = require('../bot/BotManager');
  const botClientBridge = require('../dashboard/middleware/botClient');

  assert(
    bmTest.getClientOptions().intents.includes(GatewayIntentBits.Guilds),
    'BotManager must enable GatewayIntentBits.Guilds on every client'
  );

  const prevClients = new Map(bmTest.clients);
  bmTest.clients.clear();

  // Cold-start connecting client (!isReady())
  bmTest.clients.set('connecting_bot', {
    user: null,
    isReady: () => false,
    guilds: { cache: new Map() }
  });
  const connStateCold = botClientBridge.getBotConnectionState([]);
  assert.strictEqual(connStateCold.anyReady, false);
  assert.strictEqual(connStateCold.anyConnecting, true, 'Connecting client must trigger anyConnecting=true');

  // Secondary ready client holds guild '999888777666' (string ID) + fetch fallback for '111222333444'
  let fetchedGidSeen = null;
  bmTest.clients.set('secondary_ready', {
    user: { id: '555444333222', tag: 'TestBot#0001' },
    isReady: () => true,
    guilds: {
      cache: new Map([['999888777666', { id: '999888777666', name: 'Secondary Guild', icon: null, memberCount: 12 }]]),
      fetch: async (gid) => {
        fetchedGidSeen = gid;
        if (gid === '111222333444') return { id: '111222333444', name: 'Fetched Guild' };
        return null;
      }
    }
  });

  // Numeric-to-string normalization + multi-client scan
  assert.strictEqual(await botClientBridge.isBotInGuild(999888777666), true, 'Must normalize numeric guildId to string and find on secondary client');
  // Fallback fetch when cache misses on ready client
  assert.strictEqual(await botClientBridge.isBotInGuild('111222333444'), true, 'Must fall back to client.guilds.fetch(gid) when cache misses');
  assert.strictEqual(fetchedGidSeen, '111222333444');
  // Absent guild returns false (no false-positive from db.guilds.get default!)
  assert.strictEqual(await botClientBridge.isBotInGuild('777000777000'), false, 'Absent guild must return false');

  // Restore original client map
  bmTest.clients.clear();
  for (const [k, v] of prevClients.entries()) bmTest.clients.set(k, v);
  console.log('Multi-Client Guild Membership Check & Cold-Start State: PASSED');

  // 18. Centralized Rich Embed Builder & Branding Config
  console.log('\n[18/18] Testing Centralized createRichEmbed() Slots, Limits, Presets & Overrides...');
  const { createRichEmbed, LIMITS } = require('../bot/utils/embedBuilder');
  const minEmbed = createRichEmbed({
    guild: { id: '1', name: 'Test Server', iconURL: () => 'https://cdn.discordapp.com/icons/1/icon.png' }
  }).toJSON();
  for (const k of ['color', 'author', 'title', 'url', 'description', 'fields', 'thumbnail', 'footer', 'timestamp']) {
    assert(minEmbed[k] !== undefined && minEmbed[k] !== null, `Minimal embed missing slot: ${k}`);
  }
  assert(minEmbed.author.name && minEmbed.author.icon_url && minEmbed.author.url, 'Embed author incomplete');
  assert.strictEqual(minEmbed.author.name, 'Test Server', 'Default author must be guild name');
  assert.strictEqual(minEmbed.footer.text, 'Test Server', 'Default footer must be guild name with zero OmniBots branding');
  assert(minEmbed.footer.icon_url, 'Embed footer missing icon_url');
  assert.strictEqual(minEmbed.image, undefined, 'Must not inject hardcoded omnibots-banner.png when no banner is configured');
  assert(!/omnibots|powered by/i.test(JSON.stringify(minEmbed)), 'Default embed must contain zero OmniBots or Powered by strings');
  assert(/^https?:\/\//.test(minEmbed.thumbnail.url), 'Embed thumbnail must be valid http(s) URL');

  // Extreme stress clamping + invalid URL rejection + >25 fields + 6000 total budget
  const hugeFields = Array.from({ length: 30 }, (_, i) => ({ name: 'F'.repeat(300) + i, value: 'V'.repeat(1200), inline: true }));
  const clamped = createRichEmbed({
    title: 'T'.repeat(400),
    description: 'D'.repeat(5000),
    authorName: 'A'.repeat(400),
    footerText: 'X'.repeat(2500),
    url: 'javascript:alert(1)',
    thumbnail: '/relative/bad.png',
    image: '',
    fields: hugeFields
  }).toJSON();
  assert(clamped.title.length <= LIMITS.TITLE);
  assert(clamped.author.name.length <= LIMITS.AUTHOR_NAME);
  assert(clamped.footer.text.length <= LIMITS.FOOTER_TEXT);
  assert(clamped.fields.length <= LIMITS.FIELDS_MAX);
  // Custom BASE_URL & zero third-party fallback check (clear any DASHBOARD_URL set by earlier test suites)
  const prevBaseUrl = process.env.BASE_URL;
  const prevDashUrl = process.env.DASHBOARD_URL;
  delete process.env.BASE_URL;
  delete process.env.DASHBOARD_URL;

  const clampedNoBase = createRichEmbed({
    title: 'T'.repeat(300),
    authorName: 'A'.repeat(300),
    description: 'D'.repeat(4200),
    footerText: 'F'.repeat(2100),
    url: 'javascript:alert(1)',
    thumbnailUrl: '/relative/path.png',
    fields: Array.from({ length: 30 }, (_, i) => ({ name: `N${i}`, value: `V${i}`.repeat(400) }))
  }).toJSON();
  assert.strictEqual(clampedNoBase.url, undefined, 'Invalid url without configured BASE_URL must be omitted');
  assert(/^https?:\/\//.test(clamped.thumbnail.url), 'Relative thumbnail must fall back');
  assert.strictEqual(clamped.image, undefined, 'Empty image without guild/env banner must be omitted');
  let totalChars = clamped.title.length + clamped.author.name.length + clamped.description.length + clamped.footer.text.length;
  for (const f of clamped.fields) totalChars += f.name.length + f.value.length;
  assert(totalChars <= LIMITS.TOTAL_CHARS, `Total embed chars exceeded 6000: ${totalChars}`);

  const cleanDefaultEmbed = createRichEmbed({ module: 'Music' }).toJSON();
  assert(!/aimsetu/i.test(JSON.stringify(cleanDefaultEmbed)), 'Default embed must NEVER reference aimsetu');
  assert.strictEqual(cleanDefaultEmbed.url, undefined, 'Default embed must omit url when BASE_URL is unset');

  process.env.BASE_URL = 'https://panel.example.com';
  const customBaseEmbed = createRichEmbed({ module: 'Music' }).toJSON();
  assert(customBaseEmbed.url === 'https://panel.example.com/' || customBaseEmbed.url === 'https://panel.example.com');
  if (prevBaseUrl === undefined) delete process.env.BASE_URL;
  else process.env.BASE_URL = prevBaseUrl;
  if (prevDashUrl === undefined) delete process.env.DASHBOARD_URL;
  else process.env.DASHBOARD_URL = prevDashUrl;

  const premOverride = createRichEmbed({
    isPremium: true,
    overrides: {
      color: '#10B981',
      banner: 'https://example.com/custom-banner.png',
      thumbnail: 'https://example.com/custom-thumb.png',
      footerText: 'VIP Guild Footer',
      footerIcon: 'https://example.com/custom-icon.png'
    },
    module: 'Announcements'
  }).toJSON();
  assert.strictEqual(premOverride.color, 0x10B981);
  assert.strictEqual(premOverride.image.url, 'https://example.com/custom-banner.png');
  assert.strictEqual(premOverride.thumbnail.url, 'https://example.com/custom-thumb.png');
  assert.strictEqual(premOverride.footer.text, 'VIP Guild Footer');
  assert.strictEqual(premOverride.footer.icon_url, 'https://example.com/custom-icon.png');

  // Verify root utils/embedBuilder.js re-export, strict URL validation, guild banner, footer default, timestamp:false & PNG banner
  const rootEmbedMod = require('../utils/embedBuilder');
  const botEmbedMod = require('../bot/utils/embedBuilder');
  assert.strictEqual(rootEmbedMod.createRichEmbed, botEmbedMod.createRichEmbed, 'utils/embedBuilder.js must re-export canonical bot/utils/embedBuilder.js');
  assert.strictEqual(botEmbedMod.sanitizeEmbedUrl('https://'), null, 'Malformed URL must be rejected');
  assert.strictEqual(botEmbedMod.sanitizeEmbedUrl('http://bad host/a'), null, 'Whitespace URL must be rejected');
  assert.strictEqual(botEmbedMod.sanitizeEmbedUrl('javascript:alert(1)'), null, 'Non-http URL must be rejected');

  const richDefaults = botEmbedMod.createRichEmbed({
    title: 'Slots Parity',
    titleUrl: 'https://panel.example.com/docs',
    authorUrl: 'https://panel.example.com/author',
    description: 'Testing guild banner & clean server-only footer.',
    fields: [{ name: 'Empty', value: '', inline: true }],
    module: 'Verification'
  }, {
    guild: {
      id: '123456',
      name: 'Alpha Server',
      iconURL: () => 'https://cdn.discordapp.com/icons/123/icon.png',
      bannerURL: () => 'https://cdn.discordapp.com/banners/123/banner.png'
    },
    client: {
      user: {
        username: 'CustomTestBot',
        displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/999/bot.png'
      }
    }
  }).toJSON();
  assert.strictEqual(richDefaults.author.url, 'https://panel.example.com/author');
  assert.strictEqual(richDefaults.url, 'https://panel.example.com/docs');
  assert.strictEqual(richDefaults.image.url, 'https://cdn.discordapp.com/banners/123/banner.png', 'Default banner must prefer guild.bannerURL()');
  assert.strictEqual(richDefaults.footer.text, 'Alpha Server', `Unexpected footer: ${richDefaults.footer.text}`);
  assert.strictEqual(richDefaults.footer.icon_url, 'https://cdn.discordapp.com/icons/123/icon.png');
  assert(!/omnibots|powered by/i.test(JSON.stringify(richDefaults)), 'Outgoing embed defaults must not contain OmniBots or Powered by');
  assert.strictEqual(richDefaults.fields[0].value, '—', 'Empty field value must fall back to em-dash');

  const noTs = botEmbedMod.createRichEmbed({
    title: 'No Timestamp',
    description: 'Timestamp disabled',
    timestamp: false,
    url: ''
  }).toJSON();
  assert.strictEqual(noTs.timestamp, undefined, 'timestamp: false must omit timestamp');
  assert.strictEqual(noTs.footer, undefined, 'No guild + no custom footer must omit footer completely');
  assert(!/omnibots|powered by/i.test(JSON.stringify(noTs)), 'Outgoing embed without guild must not contain OmniBots or Powered by');
  assert(fs.existsSync(path.join(__dirname, '..', 'dashboard', 'public', 'images', 'default-embed-banner.png')), 'Hosted PNG banner must exist');
  console.log('Centralized createRichEmbed() Slots, Limits, Presets & Overrides: PASSED');

  console.log('\n========================================');
  console.log('ALL 18 TEST SUITES PASSED FLAWLESSLY!');
  console.log('========================================');
}

if (process.argv.includes('--setup-isolated')) {
  runIsolatedSetupTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('SETUP E2E FAILURE:', err);
      process.exit(1);
    });
} else {
  runTests()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('\n❌ TEST FAILURE:', err);
      process.exit(1);
    });
}
