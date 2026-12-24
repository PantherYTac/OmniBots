// Global BigInt JSON serialization polyfill
if (typeof BigInt !== 'undefined' && !BigInt.prototype.toJSON) {
  BigInt.prototype.toJSON = function () {
    return this.toString();
  };
}

const db = require('./database');
const setupState = require('./setupState');
const instanceSettings = require('./instanceSettings');
const logger = require('./utils/logger');
const helpers = require('./utils/helpers');
const password = require('./utils/password');

module.exports = {
  db,
  setupState,
  instanceSettings,
  logger,
  helpers,
  password
};
