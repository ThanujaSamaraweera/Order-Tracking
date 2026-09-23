'use strict';

const Redis = require('ioredis');
const zlib = require('node:zlib');
const fs = require('node:fs/promises');

let redisClient;
let redisLoggedUnavailable = false;

/**
 * Returns a shared Redis client, creating one on first call.
 * Connects using REDIS_HOST, REDIS_PORT, REDIS_DB from process.env.
 */
function getRedisClient() {
  if (!redisClient) {
    redisClient = new Redis({
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT) || 6379,
      db: Number(process.env.REDIS_DB) || 0,
      lazyConnect: false,
      maxRetriesPerRequest: 1,
      retryStrategy(times) {
        if (times > 2) {
          if (!redisLoggedUnavailable) {
            redisLoggedUnavailable = true;
            console.warn('Redis offline: running with in-memory snapshot cache.');
          }
          return null;
        }
        return 500;
      }
    });
    redisClient.on('connect', () => {
      redisLoggedUnavailable = false;
      console.log(`Redis connected (db ${process.env.REDIS_DB || 0})`);
    });
    redisClient.on('error', error => {
      if (!redisLoggedUnavailable) {
        redisLoggedUnavailable = true;
        console.warn('Redis offline: running with in-memory snapshot cache.');
      }
    });
  }
  return redisClient;
}

/**
 * Gracefully disconnect the shared Redis client.
 */
async function closeRedis() {
  if (redisClient) {
    const client = redisClient;
    redisClient = null;
    await client.quit().catch(() => {});
  }
}

/**
 * Redis-backed store for order snapshots.
 * Drop-in replacement for the old createDiskStore — exposes read() and write().
 */
function createRedisStore(key, source) {
  const redis = getRedisClient();
  const redisKey = `orders:${key}`;
  return {
    async read() {
      try {
        const raw = await redis.get(redisKey);
        if (!raw) return null;
        const saved = JSON.parse(raw);
        if (saved.version !== 1 || saved.source !== source || !Array.isArray(saved.orders) ||
            !Number.isFinite(Date.parse(saved.updatedAt)) || Date.parse(saved.updatedAt) > Date.now() + 60000 ||
            !saved.orders.every(row => row && typeof row.orderNumber === 'string' && typeof row.suffix === 'string' && typeof row.searchText === 'string')) return null;
        return { orders: saved.orders, updatedAt: saved.updatedAt };
      } catch (error) {
        if (!redisLoggedUnavailable) console.warn('Redis order cache read failed:', error.message);
        return null;
      }
    },
    async write(snapshot) {
      try {
        const data = JSON.stringify({ version: 1, source, ...snapshot });
        await redis.set(redisKey, data);
      } catch (error) {
        if (!redisLoggedUnavailable) console.error('Redis order cache write failed:', error.message);
      }
    }
  };
}

function createDiskStore(filename, source) {
  return {
    async read() {
      try {
        const raw = await fs.readFile(filename);
        const uncompressed = await new Promise((resolve, reject) => {
          zlib.gunzip(raw, (err, buf) => err ? reject(err) : resolve(buf));
        });
        const saved = JSON.parse(uncompressed.toString('utf8'));
        if (saved.version !== 1 || saved.source !== source || !Array.isArray(saved.orders) ||
            !Number.isFinite(Date.parse(saved.updatedAt)) || Date.parse(saved.updatedAt) > Date.now() + 60000 ||
            !saved.orders.every(row => row && typeof row.orderNumber === 'string' && typeof row.suffix === 'string' && typeof row.searchText === 'string')) return null;
        return { orders: saved.orders, updatedAt: saved.updatedAt };
      } catch {
        return null;
      }
    },
    async write(snapshot) {
      try {
        const data = JSON.stringify({ version: 1, source, ...snapshot });
        const compressed = await new Promise((resolve, reject) => {
          zlib.gzip(data, (err, buf) => err ? reject(err) : resolve(buf));
        });
        await fs.writeFile(filename, compressed);
      } catch (error) {
        // failed persistence does not discard a successful ERP update
      }
    }
  };
}

function createSnapshotCache(loader, { ttl = 300000, retryDelay = 60000, now = Date.now, store, onError = () => {} } = {}) {
  let cached = null;
  let pending = null;
  let lastError = null;
  let retryAt = 0;
  let timer;
  const ready = Promise.resolve().then(() => store?.read()).then(saved => { if (saved) cached = saved; })
    .catch(error => { onError(error); });
  function status() {
    return {
      available: Boolean(cached), updatedAt: cached?.updatedAt ?? null,
      refreshing: Boolean(pending),
      stale: Boolean(cached && now() - Date.parse(cached.updatedAt) >= ttl),
      refreshError: lastError ? 'ERP update failed. Showing the last saved data.' : null
    };
  }
  function refresh() {
    if (pending) return pending;
    pending = ready.then(loader).then(async orders => {
      // Replace the whole snapshot only after a successful load.
      cached = { orders, updatedAt: new Date(now()).toISOString() };
      lastError = null;
      retryAt = 0;
      if (store) await store.write(cached).catch(onError);
      return cached;
    }).catch(error => {
      lastError = error;
      retryAt = now() + retryDelay;
      onError(error);
      throw error;
    }).finally(() => { pending = null; });
    return pending;
  }
  async function get(force = false) {
    await ready;
    if (!pending && (force || (!cached || status().stale) && now() >= retryAt)) {
      refresh().catch(() => {});
    }
    return cached ? { ...cached, ...status() } : null;
  }
  function start() {
    if (timer) return;
    get().catch(onError);
    timer = setInterval(() => { get().catch(onError); }, Math.min(ttl, 30000));
    timer.unref?.();
  }
  function stop() { clearInterval(timer); timer = undefined; }
  return { get, refresh, status, start, stop, ready };
}

/**
 * Redis-backed material cache with in-memory in-flight deduplication.
 * Replaces the old in-memory Map-based createMaterialCache.
 */
function createMaterialCache(loader, { ttl = 300000, maxEntries = 500, now = Date.now } = {}) {
  const memory = new Map();
  const pending = new Map();
  let generation = 0;

  function prune() {
    const current = now();
    for (const [k, entry] of memory) {
      if (current >= entry.expiresAt) memory.delete(k);
    }
    while (memory.size > maxEntries) {
      const oldestKey = memory.keys().next().value;
      memory.delete(oldestKey);
    }
  }

  async function get(orderNumber, suffix) {
    const normSuffix = Number(suffix);
    const key = `${orderNumber}:${normSuffix}`;
    const current = now();

    const hit = memory.get(key);
    if (hit && current < hit.expiresAt) {
      memory.delete(key);
      memory.set(key, hit);
      return hit.value;
    }

    if (pending.has(key)) return pending.get(key);

    const taskGen = generation;
    const task = Promise.resolve().then(() => loader(orderNumber, normSuffix)).then(materials => {
      if (generation === taskGen) {
        memory.set(key, { value: materials, expiresAt: now() + ttl });
        prune();
      }
      return materials;
    }).finally(() => {
      if (pending.get(key) === task) pending.delete(key);
    });

    pending.set(key, task);
    return task;
  }

  function clear() {
    generation++;
    memory.clear();
    pending.clear();
  }

  return { get, clear };
}

module.exports = { getRedisClient, closeRedis, createRedisStore, createDiskStore, createSnapshotCache, createMaterialCache };
