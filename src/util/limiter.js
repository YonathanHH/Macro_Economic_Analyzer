'use strict';

/**
 * Bounded-concurrency task runner.
 *
 * Without this, a burst of Slack messages fired one OpenRouter request per
 * message simultaneously, which reliably tripped rate limits on free-tier
 * models. Tasks queue in FIFO order and at most `maxConcurrent` run at once.
 */

/**
 * @param {number} maxConcurrent
 */
function createLimiter(maxConcurrent) {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
    throw new TypeError('maxConcurrent must be a positive integer');
  }

  let active = 0;
  /** @type {Array<() => void>} */
  const queue = [];

  function next() {
    if (active >= maxConcurrent) return;
    const start = queue.shift();
    if (!start) return;
    active += 1;
    start();
  }

  /**
   * @template T
   * @param {() => Promise<T> | T} task
   * @returns {Promise<T>}
   */
  function run(task) {
    return new Promise((resolve, reject) => {
      queue.push(() => {
        (async () => task())()
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            next();
          });
      });
      next();
    });
  }

  return {
    run,
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
  };
}

module.exports = { createLimiter };
