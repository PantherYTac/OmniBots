/**
 * Express Async Error Wrapper & Promise Timeout Guard
 * Prevents unhandled async rejections or hung upstream calls from causing LiteSpeed request timeouts.
 */

function asyncHandler(fn) {
  return function wrappedAsyncHandler(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function withTimeout(promise, ms = 8000, fallbackValue = null) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
      if (timer.unref) timer.unref();
    })
  ]);
}

module.exports = {
  asyncHandler,
  withTimeout
};
