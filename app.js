/**
 * OmniBots Root Entrypoint (Hostinger lsnode / Passenger / node app.js)
 * Binds Express immediately before background DB initialization or bot logins.
 */

const { app, startDashboard } = require('./dashboard/server');

if (require.main === module) {
  const runDash = process.env.RUN_DASHBOARD !== 'false';
  if (runDash) {
    startDashboard();
  } else {
    const { startBot } = require('./bot/index');
    startBot();
  }
}

module.exports = { app, startDashboard };
