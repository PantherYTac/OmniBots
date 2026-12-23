/**
 * OmniBots Root Entrypoint (Hostinger lsnode / Passenger / node app.js)
 * Requiring ./dashboard/server binds Express synchronously and unconditionally (< 1s)
 * before running background database initialization or bot logins.
 */

const { app, server, startDashboard } = require('./dashboard/server');

module.exports = { app, server, startDashboard };
