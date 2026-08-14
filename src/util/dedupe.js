'use strict';

/**
 * Fixed-size TTL cache of recently handled event keys.
 *
 * Slack can redeliver a message event (reconnects, retries). Without a guard
 * the bot posts the same analysis twice and pays for it twice. Keys expire so
 * memory cannot grow without bound in a long-running process.
 */

/**
 * @param {object} [options]
 * @param {number} [options.ttlMs]
 * @param {number} [options.maxEntries]
 * @param {() => number} [options.now] Injectable clock for tests.
 */
function createSeenCache({ ttlMs = 10 * 60 * 1000, maxEntries = 1000, now = Date.now } = {}) {
  /** @type {Map<string, number>} */
  const entries = new Map();

  function expire() {
    const cutoff = now() - ttlMs;
    for (const [key, seenAt] of entries) {
      if (seenAt <= cutoff) entries.delete(key);
      else break; // Map preserves insertion order, so the rest are newer.
    }
  }

  // Enforced after insertion, so the map never exceeds maxEntries even
  // momentarily.
  function enforceCap() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
  }

  return {
    /**
     * Record a key. Returns true when it was already present (i.e. duplicate).
     * @param {string} key
     * @returns {boolean}
     */
    checkAndAdd(key) {
      expire();
      if (entries.has(key)) return true;
      entries.set(key, now());
      enforceCap();
      return false;
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createSeenCache };
