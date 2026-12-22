const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

/**
 * Database layer with three storage modes, chosen automatically:
 *
 *  1. Cloud mode — TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN) set: every query
 *     runs against a persistent Turso/libSQL database. Most robust option.
 *  2. Blob mode — on Vercel with BLOB_READ_WRITE_TOKEN and SESSION_SECRET set:
 *     the SQLite file is pulled (decrypted) from Vercel Blob at cold start and
 *     flushed (encrypted) back after every write. Survives deploys and is
 *     shared across instances; concurrent writers resolve last-write-wins.
 *  3. Local mode — plain file database (data/library.db when developing).
 *
 * The API mirrors the old `db.prepare(sql).get/all/run(...)` shape, except
 * every call returns a Promise — call sites `await` it.
 */

const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || undefined;
const useCloud = !!(TURSO_URL && TURSO_TOKEN);

const DB_BLOB_KEY = process.env.DB_BLOB_KEY || 'db/library.db.enc';
const useBlob =
  !useCloud &&
  !!process.env.VERCEL &&
  !!process.env.BLOB_READ_WRITE_TOKEN &&
  !!process.env.SESSION_SECRET;

let blob = null;
if (useBlob) blob = require('@vercel/blob');

const DATA_DIR = process.env.VERCEL ? '/tmp' : path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'library.db');

let cloud = null;
let sqlite = null;

if (useCloud) {
  const { createClient } = require('@libsql/client');
  cloud = createClient({ url: TURSO_URL, authToken: TURSO_TOKEN });
  console.log('✅ Using persistent Turso cloud database');
} else {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (process.env.VERCEL && !useBlob) {
    console.warn(
      '⚠️  No BLOB_READ_WRITE_TOKEN/SESSION_SECRET — falling back to ephemeral /tmp database. Data will NOT survive deploys.'
    );
  }
}

// --- blob persistence helpers ----------------------------------------------

function cipherKey() {
  return crypto.createHash('sha256').update(String(process.env.SESSION_SECRET)).digest();
}

function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cipherKey(), iv);
  const body = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decrypt(buf) {
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const body = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', cipherKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function isNotFound(err) {
  if (!err) return false;
  return (
    err.name === 'BlobNotFoundError' ||
    err.name === 'BlobStoreNotFoundError' ||
    /not found/i.test(String(err.message || ''))
  );
}

function openSqlite() {
  const { DatabaseSync } = require('node:sqlite');
  sqlite = new DatabaseSync(DB_PATH);
}

let remoteStamp = null; // uploadedAt of the blob copy we last synced with
let dirty = false; // local writes not yet pushed
let lastCheckAt = 0;
let booted = false;
let writeInProgress = false; // a mutation/push is running — never pull over it
// Set when the stored database exists but could not be read (wrong key, broken
// object, network). Such an instance must never push, or it would replace the
// real database with the empty one it started from.
let pullFailed = false;
// True while the code that holds the cross-instance lock is doing the writing,
// so the write path does not try to take the same lock again.
let lockManaged = false;

/**
 * Read the persisted database straight from origin storage.
 *
 * Public blob URLs are served through Vercel's CDN, which can hand back the
 * previous body for a while after a fresh overwrite (the SDK's `useCache:
 * false` is only honoured for private stores, so `get()` does not help here).
 * Decrypting a stale body reverted the local copy and silently dropped writes
 * that had already been saved. A unique query string per read forces the edge
 * to miss and pull the current object from origin.
 */
async function downloadDb(meta) {
  const url = new URL(meta.url);
  url.searchParams.set('v', String(meta.uploadedAt || ''));
  url.searchParams.set('n', `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const res = await fetch(url.toString(), { cache: 'no-store' });
  if (!res.ok) {
    const err = new Error(`blob download failed (HTTP ${res.status})`);
    if (res.status === 404) err.name = 'BlobNotFoundError';
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Identify a specific version of the stored database. `uploadedAt` alone is
 * only second-precise, and `put()` does not always return it, so the etag/size
 * keeps two writes in the same second distinguishable.
 */
function stampOf(meta) {
  if (!meta) return null;
  return [meta.uploadedAt || '', meta.etag || '', meta.size || ''].join('|');
}

/**
 * Every local read/write runs through this queue. A pull from Blob rewrites the
 * SQLite file on disk, so letting one run while another request is mid-insert
 * would overwrite that request's row and make writes vanish.
 */
let opQueue = Promise.resolve();
function withLock(task) {
  const run = opQueue.catch(() => {}).then(task);
  opQueue = run.then(() => {}, () => {});
  return run;
}

/** Download + decrypt the persisted database into /tmp (cold start). */
async function pullFromBlob() {
  try {
    const meta = await blob.head(DB_BLOB_KEY);
    fs.writeFileSync(DB_PATH, decrypt(await downloadDb(meta)));
    remoteStamp = stampOf(meta);
    dirty = false;
    console.log('✅ Loaded persisted database from Blob');
    return true;
  } catch (err) {
    if (isNotFound(err)) {
      console.log('ℹ️  No persisted database in Blob yet — starting fresh');
      return false;
    }
    pullFailed = true;
    console.warn(
      '⚠️  Could not load the stored database:', err.message,
      '— this instance will not write to storage.'
    );
    return false;
  }
}

function fileStamp() {
  try {
    const stat = fs.statSync(DB_PATH);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (_) {
    return null;
  }
}

/** Rows in the local copy, used to spot a database that is empty by accident. */
function localUserCount() {
  return localCount('users');
}

function localCount(table) {
  try {
    return sqlite ? Number(sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c) || 0 : 0;
  } catch (_) {
    return 0;
  }
}

let pushQueue = Promise.resolve();

// --- cross-instance write lock ---------------------------------------------
// Each request can land on a different lambda, and two lambdas writing at once
// would each upload a snapshot missing the other's row (last write wins, one
// change lost). A blob created with allowOverwrite:false is an atomic "only if
// absent" create, so it makes a usable lock between instances.
const LOCK_KEY = `${DB_BLOB_KEY}.lock`;
const LOCK_TIMEOUT_MS = parseInt(process.env.DB_LOCK_TIMEOUT_MS, 10) || 12000;
const LOCK_STALE_MS = 20000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function acquireLock() {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      await blob.put(LOCK_KEY, String(Date.now()), {
        access: 'public',
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: 'text/plain',
      });
      return true;
    } catch (_) {
      // Someone holds it. Break it only when it looks abandoned (crashed lambda).
      try {
        const meta = await blob.head(LOCK_KEY);
        const heldSince = Date.parse(meta.uploadedAt || '') || 0;
        if (heldSince && Date.now() - heldSince > LOCK_STALE_MS) {
          await blob.del(LOCK_KEY);
          continue;
        }
      } catch (_) {
        // Lock vanished between the put and the head — retry straight away.
        continue;
      }
      await sleep(120 + Math.floor(Math.random() * 220));
    }
  }
  return false;
}

async function releaseLock() {
  try {
    await blob.del(LOCK_KEY);
  } catch (_) {
    // A leftover lock is broken by the staleness check above.
  }
}

/** Encrypt + upload the local database. Serialized so writes never interleave. */
function pushToBlob() {
  pushQueue = pushQueue.catch(() => {}).then(async () => {
    if (pullFailed) {
      console.warn('⚠️  Skipping database upload: the stored copy could not be read at startup.');
      return;
    }

    // Never overwrite a stored database with an empty one. A store that already
    // holds a database with accounts must not be replaced by a blank file — that
    // is what a failed pull looks like, and it would wipe every user and book.
    let remoteExists = false;
    try {
      await blob.head(DB_BLOB_KEY);
      remoteExists = true;
    } catch (err) {
      if (!isNotFound(err)) {
        console.warn('⚠️  Skipping database upload: storage could not be reached (', err.message, ').');
        return;
      }
    }
    if (remoteExists && localUserCount() === 0) {
      console.warn('⚠️  Skipping database upload: refusing to replace the stored database with an empty one.');
      return;
    }

    const plain = fs.readFileSync(DB_PATH);
    const payload = encrypt(plain);
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const meta = await blob.put(DB_BLOB_KEY, payload, {
          access: 'public',
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: 'application/octet-stream',
        });
        dirty = false;
        // `put()` does not reliably report `uploadedAt`, and guessing it made
        // the next write pull a copy over the row we had just saved. Record the
        // real version from head() instead.
        try {
          remoteStamp = stampOf(await blob.head(DB_BLOB_KEY));
        } catch (_) {
          remoteStamp = stampOf(meta);
        }
        console.log(
          '⬆️  Database uploaded (users=' + localUserCount() +
            ', reviews=' + localCount('reviews') + ', ' + payload.length + ' bytes)'
        );
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    throw lastErr;
  });
  return pushQueue;
}

/**
 * Before writing, refresh from blob if another instance has pushed since we
 * last synced — keeps stale instances from clobbering newer data. Throttled
 * so a burst of writes only checks once.
 */
async function refreshIfStale(force = false, forcePull = false) {
  if (!useBlob || writeInProgress) return;
  if (dirty && !forcePull) return;
  const now = Date.now();
  // Mutations always check the remote copy so another instance's upload is
  // never clobbered by a stale local snapshot. Reads check at most every 2s
  // so a freshly uploaded book shows up on every instance quickly.
  if (!force && now - lastCheckAt < 2000) return;
  lastCheckAt = now;
  try {
    const meta = await blob.head(DB_BLOB_KEY);
    const stamp = stampOf(meta);
    if (remoteStamp && stamp && stamp === remoteStamp) return;
    await replaceFromBlob(meta);
    console.log('🔄 Refreshed database from Blob (another instance wrote)');
  } catch (err) {
    if (!isNotFound(err)) console.warn('⚠️  Blob refresh failed:', err.message);
  }
}

/** Replace the local copy with the stored one, whatever its version. */
async function pullOverwrite() {
  const meta = await blob.head(DB_BLOB_KEY);
  await replaceFromBlob(meta);
}

async function replaceFromBlob(meta) {
  fs.writeFileSync(DB_PATH, decrypt(await downloadDb(meta)));
  remoteStamp = stampOf(meta);
  dirty = false;
  try { sqlite.close(); } catch (_) {}
  openSqlite();
}

async function persistAfterWrite() {
  if (!useBlob || !booted) return; // boot does a single push when it finishes
  dirty = true;
  try {
    await pushToBlob();
    return true;
  } catch (err) {
    console.warn('⚠️  Could not persist database to Blob:', err.message);
    return false;
  }
}

// Statements applied locally while another instance held the lock. They are
// replayed onto the freshly pulled copy before the retry upload, so neither
// side's change is lost.
const pendingWrites = [];

function replayPendingWrites() {
  if (!pendingWrites.length) return 0;
  let replayed = 0;
  for (const write of pendingWrites.splice(0)) {
    try {
      sqlite.prepare(write.sql).run(...write.params);
      replayed += 1;
    } catch (err) {
      console.warn('⚠️  Could not replay a queued database change:', err.message);
    }
  }
  return replayed;
}

let retryTimer = null;
let retryAttempt = 0;

/**
 * Retry an upload that could not run while another instance held the lock.
 * Uploading without the lock would overwrite whatever that instance just
 * saved, so the change waits and is then merged onto the stored copy.
 */
function scheduleRetryPush() {
  if (retryTimer) return;
  retryAttempt += 1;
  const delay = Math.min(500 * 2 ** (retryAttempt - 1), 10000);
  if (retryAttempt > 6) {
    console.warn('⚠️  Giving up on the pending database upload; the next write will retry.');
    retryAttempt = 0;
    return;
  }
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    const locked = await acquireLock();
    if (!locked) return scheduleRetryPush();
    try {
      // Take the current stored copy, re-apply what we changed while waiting,
      // then upload the merged result.
      await pullOverwrite();
      const replayed = replayPendingWrites();
      if (replayed > 0) {
        await pushToBlob();
        console.log('✅ Uploaded', replayed, 'queued database change(s)');
        retryAttempt = 0;
      }
    } catch (err) {
      console.warn('⚠️  Pending database upload failed:', err.message);
      scheduleRetryPush();
    } finally {
      await releaseLock();
    }
  }, delay);
  if (retryTimer.unref) retryTimer.unref();
}

const MUTATION = /^\s*(insert|update|delete|replace|create|alter|drop)\b/i;
const isMutation = (sql) => MUTATION.test(sql);

// --- raw drivers (bypass the boot gate; used by the boot sequence itself) ---

async function localWrite(apply, record) {
  // Serialise every write across instances, then pull the newest remote copy
  // inside the lock. Without the lock two lambdas could each upload a snapshot
  // that predates the other's insert, silently dropping one of them.
  // `lockManaged` means the caller already holds the lock and will release it.
  const acquired = useBlob && !lockManaged ? await acquireLock() : false;
  const locked = useBlob ? (lockManaged || acquired) : false;
  let unsynced = false;
  try {
    // Pull the newest remote copy now that nobody else can be writing, then hold
    // the critical section until the push finishes so nothing overwrites the
    // row we just inserted.
    await refreshIfStale(true);
    writeInProgress = true;
    const out = await apply();
    if (useBlob && !locked) {
      // Another instance is mid-write. Uploading now would clobber its row, so
      // keep the change locally and try again once the lock frees up.
      dirty = true;
      unsynced = true;
      if (record) pendingWrites.push(record);
      console.warn('⚠️  Database busy; queued this change for upload.');
    } else {
      await persistAfterWrite();
    }
    return out;
  } finally {
    writeInProgress = false;
    if (acquired) await releaseLock();
    if (unsynced) scheduleRetryPush();
  }
}

async function rawExec(sql) {
  if (cloud) return cloud.executeMultiple(sql);
  return withLock(async () => {
    if (isMutation(sql)) return localWrite(async () => sqlite.exec(sql));
    return sqlite.exec(sql);
  });
}

async function rawAll(sql, params) {
  if (cloud) {
    const rs = await cloud.execute({ sql, args: params });
    return rs.rows;
  }
  return withLock(async () => {
    await refreshIfStale();
    return sqlite.prepare(sql).all(...params);
  });
}

async function rawGet(sql, params) {
  if (cloud) {
    const rs = await cloud.execute({ sql, args: params });
    return rs.rows[0]; // undefined when no row, like node:sqlite
  }
  return withLock(async () => {
    await refreshIfStale();
    return sqlite.prepare(sql).get(...params);
  });
}

async function rawRun(sql, params) {
  if (cloud) return cloud.execute({ sql, args: params });
  return withLock(async () => {
    if (isMutation(sql)) {
      return localWrite(async () => sqlite.prepare(sql).run(...params), { sql, params });
    }
    await refreshIfStale();
    return sqlite.prepare(sql).run(...params);
  });
}

// --- schema + migrations (idempotent) --------------------------------------

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    age INTEGER,
    gender TEXT,
    pronouns TEXT,
    avatar_url TEXT DEFAULT '',
    instagram_handle TEXT DEFAULT '',
    otp TEXT,
    otp_expires_at INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS follows (
    follower_id TEXT NOT NULL,
    following_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (follower_id, following_id),
    FOREIGN KEY (follower_id) REFERENCES users(id),
    FOREIGN KEY (following_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT DEFAULT 'Unknown',
    description TEXT DEFAULT '',
    format TEXT NOT NULL,
    genres TEXT DEFAULT '[]',
    language TEXT DEFAULT 'English',
    original_filename TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    uploader_id TEXT,
    uploader_name TEXT DEFAULT 'Anonymous',
    uploader_avatar TEXT DEFAULT '',
    uploader_profile_url TEXT DEFAULT '',
    rights_attested INTEGER NOT NULL DEFAULT 0,
    is_public_domain INTEGER NOT NULL DEFAULT 0,
    share_with_others INTEGER NOT NULL DEFAULT 1,
    written_by_me INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'visible',
    file_size INTEGER DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (uploader_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS reading_progress (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(book_id, client_id),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS ratings (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(book_id, client_id),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS bookmarks (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    label TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS reading_stats (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    time_spent INTEGER NOT NULL DEFAULT 0,
    location TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY,
    book_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    user_avatar TEXT DEFAULT '',
    rating INTEGER,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(book_id, user_id),
    FOREIGN KEY (book_id) REFERENCES books(id)
  );

  CREATE TABLE IF NOT EXISTS review_replies (
    id TEXT PRIMARY KEY,
    review_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    user_avatar TEXT DEFAULT '',
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (review_id) REFERENCES reviews(id)
  );
`;

async function tableColumns(table) {
  // pragma table-valued function works on both node:sqlite and libSQL/Turso
  return rawAll(`SELECT name FROM pragma_table_info('${table}')`, []);
}

async function migrate() {
  // Recreate tables if an old OAuth-only schema (no password_hash) is found.
  try {
    const columns = await tableColumns('users');
    if (columns.length > 0 && !columns.some((c) => c.name === 'password_hash')) {
      console.log('🔄 Old OAuth schema detected. Recreating database tables...');
      await rawExec(`
        DROP TABLE IF EXISTS reading_progress;
        DROP TABLE IF EXISTS reports;
        DROP TABLE IF EXISTS bookmarks;
        DROP TABLE IF EXISTS reading_stats;
        DROP TABLE IF EXISTS ratings;
        DROP TABLE IF EXISTS books;
        DROP TABLE IF EXISTS sessions;
        DROP TABLE IF EXISTS follows;
        DROP TABLE IF EXISTS users;
      `);
    }
  } catch (_) {
    // table does not exist yet — nothing to migrate
  }

  await rawExec(SCHEMA);

  // Incremental column migrations (idempotent, cheap no-ops once applied).
  try {
    const cols = await tableColumns('books');
    const names = cols.map((c) => c.name);
    if (!names.includes('language')) {
      await rawRun(`ALTER TABLE books ADD COLUMN language TEXT DEFAULT 'English'`, []);
      console.log('✅ Added language column to books table');
    }
    if (!names.includes('genres')) {
      await rawRun(`ALTER TABLE books ADD COLUMN genres TEXT DEFAULT '[]'`, []);
      console.log('✅ Added genres column to books table');
    }
    if (!names.includes('share_with_others')) {
      await rawRun(`ALTER TABLE books ADD COLUMN share_with_others INTEGER NOT NULL DEFAULT 1`, []);
      console.log('✅ Added share_with_others column to books table');
    }
    if (!names.includes('written_by_me')) {
      await rawRun(`ALTER TABLE books ADD COLUMN written_by_me INTEGER NOT NULL DEFAULT 0`, []);
      console.log('✅ Added written_by_me column to books table');
    }
  } catch (_) {}

  try {
    const cols = await tableColumns('users');
    if (!cols.some((c) => c.name === 'google_id')) {
      await rawRun(`ALTER TABLE users ADD COLUMN google_id TEXT`, []);
      console.log('✅ Added google_id column to users table');
    }
  } catch (_) {}
}

const ready = (async () => {
  if (!cloud) {
    if (useBlob) await pullFromBlob();
    openSqlite();
  }

  if (!useBlob) {
    await migrate();
    booted = true;
    return;
  }

  // Migrations change the stored database, so they run under the same lock as
  // any other write, on top of the newest copy. Running them unlocked made every
  // cold instance upload its own snapshot — which quietly undid writes (such as
  // a just-posted review) made by another instance moments earlier.
  lockManaged = true;
  let locked = false;
  try {
    locked = await acquireLock();
    if (locked) {
      try {
        await pullOverwrite();
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    const before = fileStamp();
    await migrate();
    // Only upload when the migrations actually changed something. An unchanged
    // copy does not need another write.
    if (locked && fileStamp() !== before) await pushToBlob();
  } catch (err) {
    console.warn('⚠️  Could not persist database to Blob:', err.message);
  } finally {
    lockManaged = false;
    if (locked) await releaseLock();
  }
  booted = true;
})();

// --- public API -------------------------------------------------------------

function prepare(sql) {
  return {
    async get(...params) {
      await ready;
      return rawGet(sql, params);
    },
    async all(...params) {
      await ready;
      return rawAll(sql, params);
    },
    async run(...params) {
      await ready;
      return rawRun(sql, params);
    },
  };
}

async function exec(sql) {
  await ready;
  return rawExec(sql);
}

module.exports = { prepare, exec, useCloud, useBlob };
