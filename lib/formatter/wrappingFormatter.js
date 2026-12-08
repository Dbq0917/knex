const transform = require('lodash/transform');
const QueryBuilder = require('../query/querybuilder');
const { compileCallback, wrapAsIdentifier } = require('./formatterUtils');

// Valid values for the `order by` clause generation.
const orderBys = ['asc', 'desc'];

// Turn this into a lookup map
const operators = transform(
  [
    '=',
    '<',
    '>',
    '<=',
    '<=>',
    '>=',
    '<>',
    '!=',
    'like',
    'not like',
    'between',
    'not between',
    'ilike',
    'not ilike',
    'exists',
    'not exist',
    'rlike',
    'not rlike',
    'regexp',
    'not regexp',
    'match',
    'similar to',
    'not similar to',
    '&',
    '|',
    '^',
    '<<',
    '>>',
    '~',
    '~=',
    '~*',
    '!~',
    '!~*',
    '#',
    '&&',
    '@>',
    '<@',
    '||',
    '&<',
    '&>',
    '-|-',
    '@@',
    '!!',
    ['?', '\\?'],
    ['?|', '\\?|'],
    ['?&', '\\?&'],
  ],
  (result, key) => {
    if (Array.isArray(key)) {
      result[key[0]] = key[1];
    } else {
      result[key] = key;
    }
  },
  {}
);

// Per-client WeakMap memo for the joined output of all-string column
// arrays. Recompiling the same query builder reuses the very same statement
// arrays, so the "split into an array, joined back into a string" step is
// repeated verbatim on every compilation. The entry keeps an element
// snapshot and the cache is only served when every current element is
// strictly equal to it, so mutating the array after the first compilation
// falls back to a fresh assembly instead of returning a stale string. Weak
// keys mean one-off rotating column arrays are never retained.
function getColumnArrayCache(client) {
  if (!client) return null;
  // A user-supplied wrapIdentifier hook may depend on query context, so
  // joined identifier output must not be memoized.
  if (client.config && typeof client.config.wrapIdentifier === 'function') {
    return null;
  }
  if (!client._columnArrayCache) {
    client._columnArrayCache = new WeakMap();
  }
  return client._columnArrayCache;
}

// Accepts a string or array of columns to wrap as appropriate. Column can be raw
function columnize(target, builder, client, bindingHolder) {
  if (!Array.isArray(target)) {
    return wrap(target, undefined, builder, client, bindingHolder);
  }

  const columns = target;
  // Fast path for the overwhelmingly common case: every column is a plain
  // identifier string. The generic path below still handles Raw instances,
  // builders, objects and other mixed entries.
  let allStrings = true;
  for (let i = 0; i < columns.length; i++) {
    if (typeof columns[i] !== 'string') {
      allStrings = false;
      break;
    }
  }
  if (allStrings) {
    const arrayCache = getColumnArrayCache(client);
    if (arrayCache) {
      const entry = arrayCache.get(columns);
      if (entry && entry.elements.length === columns.length) {
        let unchanged = true;
        for (let i = 0; i < columns.length; i++) {
          if (columns[i] !== entry.elements[i]) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return entry.sql;
      }
    }
    let str = '';
    for (let i = 0; i < columns.length; i++) {
      if (i > 0) str += ', ';
      str += wrapString(columns[i], builder, client);
    }
    if (arrayCache) {
      arrayCache.set(columns, { sql: str, elements: columns.slice() });
    }
    return str;
  }

  let str = '',
    i = -1;
  while (++i < columns.length) {
    if (i > 0) str += ', ';
    str += wrap(columns[i], undefined, builder, client, bindingHolder);
  }
  return str;
}

// Puts the appropriate wrapper around a value depending on the database
// engine, unless it's a knex.raw value, in which case it's left alone.
function wrap(value, isParameter, builder, client, bindingHolder) {
  // Fast path for identifier strings: skip the Raw/QueryBuilder probes and
  // the typeof dispatch. The only side effect on this path is parameter
  // bookkeeping, which mirrors unwrapRaw() below.
  if (typeof value === 'string') {
    if (isParameter) {
      bindingHolder.bindings.push(value);
    }
    return wrapString(value, builder, client);
  }

  const raw = unwrapRaw(value, isParameter, builder, client, bindingHolder);
  if (raw) return raw;
  switch (typeof value) {
    case 'function':
      return outputQuery(
        compileCallback(value, undefined, client, bindingHolder),
        true,
        builder,
        client
      );
    case 'object':
      return parseObject(value, builder, client, bindingHolder);
    case 'number':
      return value;
    default:
      return wrapString(value + '', builder, client);
  }
}

function unwrapRaw(value, isParameter, builder, client, bindingsHolder) {
  let query;
  if (value instanceof QueryBuilder) {
    query = client.queryCompiler(value).toSQL();
    if (query.bindings) {
      bindingsHolder.bindings.push(...query.bindings);
    }
    return outputQuery(query, isParameter, builder, client);
  }
  if (value && value.isRawInstance) {
    value.client = client;
    if (builder._queryContext) {
      value.queryContext = () => {
        return builder._queryContext;
      };
    }

    query = value.toSQL();
    if (query.bindings) {
      bindingsHolder.bindings.push(...query.bindings);
    }
    return query.sql;
  }
  if (isParameter) {
    bindingsHolder.bindings.push(value);
  }
}

function operator(value, builder, client, bindingsHolder) {
  const raw = unwrapRaw(value, undefined, builder, client, bindingsHolder);
  if (raw) return raw;
  // Common case: callers pass the canonical lowercase operator/symbol, so
  // the direct lookup avoids allocating a lowercased copy.
  const directOperator = operators[value];
  const operator = directOperator || operators[(value || '').toLowerCase()];
  if (!operator) {
    throw new TypeError(`The operator "${value}" is not permitted`);
  }
  return operator;
}

// Find a case-insensitive " as " without allocating a lowercased string.
// ASCII uppercase letters differ from lowercase by bit 0x20, so `| 32`
// folds A/S to a/s before comparing to 97 ("a") and 115 ("s").
function getAliasSeparatorIndex(value) {
  let i = -1;
  while ((i = value.indexOf(' ', i + 1)) !== -1) {
    if (
      i + 3 < value.length &&
      (value.charCodeAt(i + 1) | 32) === 97 &&
      (value.charCodeAt(i + 2) | 32) === 115 &&
      value.charCodeAt(i + 3) === 32
    ) {
      return i;
    }
  }
  return -1;
}

// Coerce to string to prevent strange errors when it's not a string.
function getIdentifierExpressionCache(client) {
  if (!client || !client._identifierCache) return null;
  // A user-supplied wrapIdentifier hook may depend on the query context
  // or be stateful, so its output must never be memoized.
  if (client.config && typeof client.config.wrapIdentifier === 'function') {
    return null;
  }
  return client._identifierCache;
}

// Coerce to string to prevent strange errors when it's not a string.
function wrapString(value, builder, client) {
  const cache = getIdentifierExpressionCache(client);
  if (cache) {
    const cached = cache.get(value);
    if (cached !== undefined) return cached;
    const wrapped = wrapStringUncached(value, builder, client);
    cache.set(value, wrapped);
    return wrapped;
  }
  return wrapStringUncached(value, builder, client);
}

function wrapStringUncached(value, builder, client) {
  const asIndex = getAliasSeparatorIndex(value);
  if (asIndex !== -1) {
    const first = value.slice(0, asIndex);
    const second = value.slice(asIndex + 4);
    return client.alias(
      wrapString(first, builder, client),
      wrapAsIdentifier(second, builder, client)
    );
  }

  let segmentStart = 0;
  let dotIndex = value.indexOf('.');

  if (dotIndex === -1) {
    return wrapAsIdentifier(value, builder, client);
  }

  let wrapped = '';
  let i = 0;

  while (dotIndex !== -1) {
    const segment = value.slice(segmentStart, dotIndex);
    if (i > 0) wrapped += '.';
    wrapped +=
      i === 0
        ? wrapString((segment || '').trim(), builder, client)
        : wrapAsIdentifier(segment, builder, client);
    segmentStart = dotIndex + 1;
    dotIndex = value.indexOf('.', segmentStart);
    i++;
  }

  return `${wrapped}.${wrapAsIdentifier(
    value.slice(segmentStart),
    builder,
    client
  )}`;
}

// Key-value notation for alias
function parseObject(obj, builder, client, formatter) {
  const ret = [];
  for (const alias in obj) {
    const queryOrIdentifier = obj[alias];
    // Avoids double aliasing for subqueries
    if (typeof queryOrIdentifier === 'function') {
      const compiled = compileCallback(
        queryOrIdentifier,
        undefined,
        client,
        formatter
      );
      compiled.as = alias; // enforces the object's alias
      ret.push(outputQuery(compiled, true, builder, client));
    } else if (queryOrIdentifier instanceof QueryBuilder) {
      ret.push(
        client.alias(
          `(${wrap(queryOrIdentifier, undefined, builder, client, formatter)})`,
          wrapAsIdentifier(alias, builder, client)
        )
      );
    } else {
      ret.push(
        client.alias(
          wrap(queryOrIdentifier, undefined, builder, client, formatter),
          wrapAsIdentifier(alias, builder, client)
        )
      );
    }
  }
  return ret.join(', ');
}

// Ensures the query is aliased if necessary.
function outputQuery(compiled, isParameter, builder, client) {
  let sql = compiled.sql || '';
  if (sql) {
    if (
      (compiled.method === 'select' || compiled.method === 'first') &&
      (isParameter || compiled.as)
    ) {
      sql = `(${sql})`;
      if (compiled.as)
        return client.alias(sql, wrapString(compiled.as, builder, client));
    }
  }
  return sql;
}

/**
 * Creates SQL for a parameter, which might be passed to where() or .with() or
 * pretty much anywhere in API.
 *
 * @param value
 * @param method Optional at least 'select' or 'update' are valid
 * @param builder
 * @param client
 * @param bindingHolder
 */
function rawOrFn(value, method, builder, client, bindingHolder) {
  if (typeof value === 'function') {
    return outputQuery(
      compileCallback(value, method, client, bindingHolder),
      undefined,
      builder,
      client
    );
  }
  return unwrapRaw(value, undefined, builder, client, bindingHolder) || '';
}

// Allocation-free, case-insensitive check for the only two valid ordering
// directions. ASCII upper/lowercase letters differ by bit 0x20, so `| 32`
// folds them before comparing against the lowercase char codes.
function isAscOrDesc(value) {
  if (typeof value !== 'string') return false;
  const { length } = value;
  if (length !== 3 && length !== 4) return false;
  const first = value.charCodeAt(0) | 32;
  if (first !== 97 && first !== 100) return false; // 'a' or 'd'
  if (length === 3) {
    return (
      (value.charCodeAt(1) | 32) === 115 && // 's'
      (value.charCodeAt(2) | 32) === 99 // 'c'
    );
  }
  return (
    (value.charCodeAt(1) | 32) === 101 && // 'e'
    (value.charCodeAt(2) | 32) === 115 && // 's'
    (value.charCodeAt(3) | 32) === 99 // 'c'
  );
}

// Specify the direction of the ordering.
function direction(value, builder, client, bindingsHolder) {
  const raw = unwrapRaw(value, undefined, builder, client, bindingsHolder);
  if (raw) return raw;
  if (isAscOrDesc(value)) return value;
  return orderBys.indexOf((value || '').toLowerCase()) !== -1 ? value : 'asc';
}

module.exports = {
  columnize,
  direction,
  operator,
  outputQuery,
  getAliasSeparatorIndex,
  rawOrFn,
  unwrapRaw,
  wrap,
  wrapString,
};
