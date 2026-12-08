'use strict';

// Bounded FIFO memo for assembled identifier expressions.
//
// Report workloads assemble the same query shapes thousands of times per
// second, and the same column name is quoted several times inside a single
// statement (select list, group by, order by, ...). Memoizing the final
// wrapped fragment skips dialect quoting (regex escapes and string builds)
// on every repeated assembly.
//
// The cache is deliberately bounded: a rotation through tens of thousands
// of distinct column names must not turn the memo into an unbounded
// retention pool. Once the capacity is reached the oldest entry is evicted
// on each insert (insertion-order FIFO); reads stay a single Map lookup
// with no reordering overhead on the hot path.
const DEFAULT_IDENTIFIER_CACHE_ENTRIES = 1024;

function createIdentifierCache(maxEntries) {
  const capacity =
    Number.isInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : DEFAULT_IDENTIFIER_CACHE_ENTRIES;
  const entries = new Map();

  return {
    get capacity() {
      return capacity;
    },

    get size() {
      return entries.size;
    },

    get(key) {
      // Read path stays a single Map lookup: reordering on every hit
      // (delete + set) dominates a hot assembly loop. Eviction uses
      // insertion order, so the cache is a bounded FIFO memo.
      return entries.get(key);
    },

    set(key, value) {
      if (entries.has(key)) {
        // Updating an existing key keeps its original insertion position.
        entries.set(key, value);
        return value;
      }
      if (entries.size >= capacity) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
      entries.set(key, value);
      return value;
    },

    has(key) {
      return entries.has(key);
    },

    clear() {
      entries.clear();
    },

    stats() {
      let approxBytes = 0;
      for (const [key, value] of entries) {
        approxBytes +=
          (key.length + (value == null ? 0 : value.length)) * 2 + 64;
      }
      return {
        entries: entries.size,
        capacity,
        approxBytes,
      };
    },
  };
}

module.exports = {
  createIdentifierCache,
  DEFAULT_IDENTIFIER_CACHE_ENTRIES,
};
