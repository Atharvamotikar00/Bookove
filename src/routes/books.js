const express = require('express');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { convertMobiToEpub } = require('../utils/convert');
const db = require('../db');
const { blobEnabled, saveFile, getFileUrl, headFile, deleteFile, BOOKS_PREFIX } = require('../utils/storage');

const router = express.Router();

const UPLOAD_DIR = process.env.VERCEL ? '/tmp/uploads' : path.join(__dirname, '..', '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 200 * 1024 * 1024 }, // 200MB
});

// Content type mapping
const CONTENT_TYPES = {
  pdf: 'application/pdf',
  epub: 'application/epub+zip',
  txt: 'text/plain; charset=utf-8',
  mobi: 'application/x-mobipocket-ebook',
};

const VALID_FORMATS = ['pdf', 'epub', 'txt', 'mobi'];
// Client uploads send the browser's MIME type, which has no charset suffix.
const DIRECT_UPLOAD_CONTENT_TYPES = [
  'application/pdf',
  'application/epub+zip',
  'text/plain',
  'application/x-mobipocket-ebook',
  'application/octet-stream',
];

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
// Vercel Functions reject request bodies over 4.5 MB, so browsers upload
// straight to Blob storage instead, in chunks (multipart), which carries the
// full 200 MB limit.

function parseGenres(genres) {
  if (!genres) return [];
  try {
    const parsed = typeof genres === 'string' ? JSON.parse(genres) : genres;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return typeof genres === 'string'
      ? genres.split(',').map((g) => g.trim()).filter(Boolean)
      : [];
  }
}

// Single source of truth for the books row, used by both the multipart upload
// (local dev) and the browser-to-Blob upload (production).
async function insertBookRow({
  bookId,
  title,
  author,
  description,
  format,
  genresArr,
  language,
  originalFilename,
  storedFilename,
  fileSize,
  user,
  writtenByMe,
  shareWithOthers,
}) {
  await db.prepare(
    `INSERT INTO books (id, title, author, description, format, genres, language, original_filename, stored_filename, uploader_id, uploader_name, uploader_avatar, rights_attested, is_public_domain, share_with_others, written_by_me, file_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    bookId,
    title.trim(),
    (author || 'Unknown').trim(),
    (description || '').trim(),
    format,
    JSON.stringify(genresArr || []),
    (language || 'English').trim(),
    originalFilename,
    storedFilename,
    user.id,
    user.username,
    user.avatar_url || '',
    writtenByMe ? 1 : 0,
    0,
    shareWithOthers ? 1 : 0,
    writtenByMe ? 1 : 0,
    fileSize || 0
  );
}

// --- List books (with optional search, format, genre, trending filter) -----
router.get('/', async (req, res) => {
  const { q, format, genre, language, sort } = req.query;

  // Trending sort: join reading_progress to count reads per book
  if (sort === 'trending') {
    let sql = `
      SELECT b.*, COUNT(rp.id) as read_count
      FROM books b
      LEFT JOIN reading_progress rp ON rp.book_id = b.id
      WHERE b.status = 'visible'`;
    const params = [];

    if (q) {
      sql += ` AND (b.title LIKE ? OR b.author LIKE ?)`;
      params.push(`%${q}%`, `%${q}%`);
    }
    if (format) {
      sql += ` AND b.format = ?`;
      params.push(format);
    }
    if (genre) {
      sql += ` AND b.genres LIKE ?`;
      params.push(`%"${genre}"%`);
    }
    if (language) {
      sql += ` AND b.language = ?`;
      params.push(language);
    }

    sql += ` GROUP BY b.id ORDER BY read_count DESC, b.created_at DESC`;
    return res.json(await db.prepare(sql).all(...params));
  }

  if (sort === 'hidden-gems') {
    let sql = `
      SELECT b.*, COUNT(rp.id) as read_count
      FROM books b
      LEFT JOIN reading_progress rp ON rp.book_id = b.id
      WHERE b.status = 'visible'`;
    const params = [];

    if (q) {
      sql += ` AND (b.title LIKE ? OR b.author LIKE ?)`;
      params.push(`%${q}%`, `%${q}%`);
    }
    if (format) {
      sql += ` AND b.format = ?`;
      params.push(format);
    }
    if (genre) {
      sql += ` AND b.genres LIKE ?`;
      params.push(`%"${genre}"%`);
    }
    if (language) {
      sql += ` AND b.language = ?`;
      params.push(language);
    }

    sql += ` GROUP BY b.id ORDER BY read_count ASC, b.created_at DESC`;
    return res.json(await db.prepare(sql).all(...params));
  }

  let sql = `SELECT * FROM books WHERE status = 'visible'`;
  const params = [];

  if (q) {
    sql += ` AND (title LIKE ? OR author LIKE ?)`;
    params.push(`%${q}%`, `%${q}%`);
  }
  if (format) {
    sql += ` AND format = ?`;
    params.push(format);
  }
  if (genre) {
    sql += ` AND genres LIKE ?`;
    params.push(`%"${genre}"%`);
  }
  if (language) {
    sql += ` AND language = ?`;
    params.push(language);
  }

  sql += ` ORDER BY created_at DESC`;
  const rows = await db.prepare(sql).all(...params);
  res.json(rows);
});

// --- Upload book ----------------------------------------------------------
router.post('/upload', upload.single('file'), async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to upload books.' });
  }

  const { title, author, description, genres, language } = req.body;
  // Multipart form fields arrive as strings, so "false" would otherwise be
  // truthy. Normalise the upload tags explicitly.
  const toBool = (v) => v === true || v === 'true' || v === 'on' || v === '1' || v === 1;
  const shareWithOthers = toBool(req.body.shareWithOthers);
  const writtenByMe = toBool(req.body.writtenByMe);

  if (!req.file) {
    return res.status(400).json({ error: 'No file provided.' });
  }

  if (!title || !title.trim()) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.status(400).json({ error: 'Title is required.' });
  }

  if (!shareWithOthers) {
    // Clean up uploaded file
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.status(400).json({ error: 'Please confirm you\'d like to share this book with other readers.' });
  }

  // Determine format from extension
  const ext = path.extname(req.file.originalname).toLowerCase().replace('.', '');
  if (!VALID_FORMATS.includes(ext)) {
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    return res.status(400).json({ error: 'Unsupported file format. Use PDF, EPUB, TXT, or MOBI.' });
  }

  const bookId = crypto.randomUUID();
  let storedFilename = req.file.filename;
  let stagedPath = req.file.path;

  // Try to convert MOBI to EPUB if Calibre is available
  let finalFormat = ext;
  if (ext === 'mobi') {
    const epubPath = await convertMobiToEpub(req.file.path, UPLOAD_DIR);
    if (epubPath) {
      storedFilename = path.basename(epubPath);
      stagedPath = epubPath;
      finalFormat = 'epub';
    }
  }

  // Persist the file to blob storage BEFORE recording it, so no DB row ever
  // points at a missing file.
  if (blobEnabled) {
    try {
      await saveFile(
        BOOKS_PREFIX + storedFilename,
        stagedPath,
        CONTENT_TYPES[finalFormat] || 'application/octet-stream'
      );
    } catch (err) {
      console.error('Blob upload failed:', err);
      try { fs.unlinkSync(req.file.path); } catch (_) {}
      if (stagedPath !== req.file.path) { try { fs.unlinkSync(stagedPath); } catch (_) {} }
      return res.status(500).json({ error: 'Failed to store the uploaded file.' });
    }
    // staged copies are disposable once the file lives in blob storage
    try { fs.unlinkSync(req.file.path); } catch (_) {}
    if (stagedPath !== req.file.path) { try { fs.unlinkSync(stagedPath); } catch (_) {} }
  }

  try {
    await insertBookRow({
      bookId,
      title,
      author,
      description,
      format: finalFormat,
      genresArr: parseGenres(genres),
      language,
      originalFilename: req.file.originalname,
      storedFilename,
      fileSize: req.file.size,
      user: req.user,
      writtenByMe,
      shareWithOthers,
    });
  } catch (err) {
    console.error('Book insert failed:', err);
    if (blobEnabled) { await deleteFile(BOOKS_PREFIX + storedFilename); }
    else { try { fs.unlinkSync(stagedPath); } catch (_) {} }
    return res.status(500).json({ error: 'Failed to record the book.' });
  }

  res.status(201).json({ id: bookId, format: finalFormat });
});

// --- Browser-direct uploads (bypasses the 4.5 MB function body limit) ------
// The browser asks for a scoped client token, PUTs the file straight to Blob
// storage, then tells us about it so the row can be created.

router.get('/upload-mode', (req, res) => {
  res.json({
    directUpload: blobEnabled,
    maxDirectBytes: MAX_UPLOAD_BYTES,
    maxBytes: MAX_UPLOAD_BYTES,
  });
});

router.post('/upload-token', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to upload books.' });
  }
  if (!blobEnabled) {
    return res.status(503).json({ error: 'Direct uploads are not configured on this server.' });
  }

  const { handleUpload } = require('@vercel/blob/client');
  try {
    const jsonResponse = await handleUpload({
      body: req.body,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        const match = /^books\/[A-Za-z0-9][A-Za-z0-9._-]*$/.exec(pathname || '');
        if (!match) throw new Error('Invalid upload path.');
        const ext = path.extname(pathname).toLowerCase().replace('.', '');
        if (!VALID_FORMATS.includes(ext)) {
          throw new Error('Unsupported file format. Use PDF, EPUB, TXT, or MOBI.');
        }
        return {
          allowedContentTypes: DIRECT_UPLOAD_CONTENT_TYPES,
          // Chunked (multipart) direct uploads can carry the full 200MB limit.
          maximumSizeInBytes: MAX_UPLOAD_BYTES,
          addRandomSuffix: false,
          allowOverwrite: false,
          tokenPayload: JSON.stringify({ userId: req.user.id }),
        };
      },
    });
    res.json(jsonResponse);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not start the upload.' });
  }
});

router.post('/upload-complete', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to upload books.' });
  }
  if (!blobEnabled) {
    return res.status(503).json({ error: 'Direct uploads are not configured on this server.' });
  }

  const body = req.body || {};
  const pathname = String(body.pathname || '');
  if (!/^books\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pathname)) {
    return res.status(400).json({ error: 'Invalid upload reference.' });
  }

  const storedFilename = pathname.slice(BOOKS_PREFIX.length);
  const ext = path.extname(storedFilename).toLowerCase().replace('.', '');
  if (!VALID_FORMATS.includes(ext)) {
    return res.status(400).json({ error: 'Unsupported file format. Use PDF, EPUB, TXT, or MOBI.' });
  }

  const title = String(body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Title is required.' });
  if (body.shareWithOthers !== true && body.shareWithOthers !== 'true') {
    return res.status(400).json({ error: "Please confirm you'd like to share this book with other readers." });
  }

  const storedUrl = await getFileUrl(pathname);
  if (!storedUrl) return res.status(404).json({ error: 'The uploaded file could not be found.' });

  const meta = await headFile(pathname);
  if (meta && meta.size > MAX_UPLOAD_BYTES) {
    await deleteFile(pathname);
    return res.status(400).json({ error: 'That file is larger than 200MB.' });
  }

  const bookId = crypto.randomUUID();
  try {
    await insertBookRow({
      bookId,
      title,
      author: body.author,
      description: body.description,
      format: ext,
      genresArr: parseGenres(body.genres),
      language: body.language,
      originalFilename: String(body.originalFilename || storedFilename).slice(0, 255),
      storedFilename,
      fileSize: meta ? meta.size : 0,
      user: req.user,
      writtenByMe: body.writtenByMe === true || body.writtenByMe === 'true',
      shareWithOthers: true,
    });
  } catch (err) {
    console.error('Book insert failed:', err);
    await deleteFile(pathname);
    return res.status(500).json({ error: 'Failed to record the book.' });
  }

  res.status(201).json({ id: bookId, format: ext });
});

// --- Delete book (owner only) ---------------------------------------------
router.delete('/:id', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to delete books.' });
  }

  const book = await db.prepare(`SELECT * FROM books WHERE id = ?`).get(req.params.id);
  if (!book) {
    return res.status(404).json({ error: 'Book not found.' });
  }

  if (book.uploader_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only delete books you uploaded.' });
  }

  // Delete the file from storage
  if (blobEnabled) {
    await deleteFile(BOOKS_PREFIX + book.stored_filename);
  } else {
    const filePath = path.join(UPLOAD_DIR, book.stored_filename);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (_) {}
    }
  }

  // Delete related records
  await db.prepare(`DELETE FROM reading_progress WHERE book_id = ?`).run(req.params.id);
  await db.prepare(`DELETE FROM reports WHERE book_id = ?`).run(req.params.id);
  await db.prepare(`DELETE FROM bookmarks WHERE book_id = ?`).run(req.params.id);
  await db.prepare(`DELETE FROM reading_stats WHERE book_id = ?`).run(req.params.id);
  await db.prepare(`DELETE FROM ratings WHERE book_id = ?`).run(req.params.id);
  await db.prepare(
    `DELETE FROM review_replies WHERE review_id IN (SELECT id FROM reviews WHERE book_id = ?)`
  ).run(req.params.id);
  await db.prepare(`DELETE FROM reviews WHERE book_id = ?`).run(req.params.id);
  await db.prepare(`DELETE FROM books WHERE id = ?`).run(req.params.id);

  res.json({ ok: true });
});

// --- Serve book file ------------------------------------------------------
// `?download=1` asks for an attachment response so browsers save the file
// instead of opening PDFs/EPUBs inline. The reader keeps the plain URL.
function contentDisposition(filename) {
  const name = filename || 'book';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

router.get('/:id/file', async (req, res) => {
  const book = await db.prepare(`SELECT * FROM books WHERE id = ?`).get(req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const contentType = CONTENT_TYPES[book.format] || 'application/octet-stream';
  const wantsDownload = req.query.download === '1' || req.query.download === 'true';
  const attachment = wantsDownload ? contentDisposition(book.original_filename) : null;

  if (blobEnabled) {
    const url = await getFileUrl(BOOKS_PREFIX + book.stored_filename);
    if (!url) return res.status(404).json({ error: 'File not found in storage.' });
    try {
      const upstream = await fetch(url);
      if (!upstream.ok || !upstream.body) {
        return res.status(502).json({ error: 'File unavailable.' });
      }
      res.setHeader('Content-Type', contentType);
      if (attachment) res.setHeader('Content-Disposition', attachment);
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return Readable.fromWeb(upstream.body).pipe(res);
    } catch (err) {
      console.error('Blob fetch failed:', err);
      return res.status(502).json({ error: 'File unavailable.' });
    }
  }

  const filePath = path.join(UPLOAD_DIR, book.stored_filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found on disk.' });
  }

  res.setHeader('Content-Type', contentType);
  if (attachment) {
    res.setHeader('Content-Disposition', attachment);
    return res.sendFile(filePath);
  }
  res.sendFile(filePath);
});

// --- Report a book --------------------------------------------------------
router.post('/:id/report', async (req, res) => {
  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const { reason } = req.body;
  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: 'A reason is required.' });
  }

  const reportId = crypto.randomUUID();
  await db.prepare(`INSERT INTO reports (id, book_id, reason) VALUES (?, ?, ?)`).run(
    reportId,
    req.params.id,
    reason.trim()
  );

  // Auto-flag the book after 3 reports
  const count = await db.prepare(`SELECT COUNT(*) as c FROM reports WHERE book_id = ?`).get(req.params.id);
  if (count && count.c >= 3) {
    await db.prepare(`UPDATE books SET status = 'flagged' WHERE id = ?`).run(req.params.id);
  }

  res.json({ ok: true });
});

// --- Reading progress -----------------------------------------------------
router.post('/:id/progress/:clientId', async (req, res) => {
  const { location } = req.body;
  const bookId = req.params.id;
  const clientId = req.params.clientId;

  try {
    await db.prepare(
      `INSERT INTO reading_progress (id, book_id, client_id, location)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(book_id, client_id) DO UPDATE SET location = excluded.location, updated_at = datetime('now')`
    ).run(crypto.randomUUID(), bookId, clientId, location || '');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save progress.' });
  }
});

router.get('/:id/progress/:clientId', async (req, res) => {
  const row = await db.prepare(
    `SELECT location FROM reading_progress WHERE book_id = ? AND client_id = ?`
  ).get(req.params.id, req.params.clientId);
  res.json({ location: row ? row.location : '' });
});

// --- Bookmark: save a bookmark --------------------------------------------
router.post('/:id/bookmark', async (req, res) => {
  const { clientId, location, label } = req.body;
  const bookId = req.params.id;

  if (!clientId) {
    return res.status(400).json({ error: 'Client ID is required.' });
  }

  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(bookId);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const bookmarkId = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO bookmarks (id, book_id, client_id, location, label)
     VALUES (?, ?, ?, ?, ?)`
  ).run(bookmarkId, bookId, clientId, location || '', label || '');

  res.json({ ok: true, id: bookmarkId });
});

// --- Bookmark: get all bookmarks for a book --------------------------------
router.get('/:id/bookmarks/:clientId', async (req, res) => {
  const rows = await db.prepare(
    `SELECT * FROM bookmarks WHERE book_id = ? AND client_id = ? ORDER BY created_at DESC`
  ).all(req.params.id, req.params.clientId);
  res.json(rows);
});

// --- Bookmark: delete a bookmark -------------------------------------------
router.delete('/:id/bookmarks/:bookmarkId', async (req, res) => {
  const { clientId } = req.body;
  await db.prepare(`DELETE FROM bookmarks WHERE id = ? AND client_id = ?`).run(
    req.params.bookmarkId,
    clientId
  );
  res.json({ ok: true });
});

// --- Reading stats: save reading session -----------------------------------
router.post('/:id/stats', async (req, res) => {
  const { clientId, timeSpent, location } = req.body;
  const bookId = req.params.id;

  if (!clientId) {
    return res.status(400).json({ error: 'Client ID is required.' });
  }

  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(bookId);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const statsId = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO reading_stats (id, book_id, client_id, time_spent, location)
     VALUES (?, ?, ?, ?, ?)`
  ).run(statsId, bookId, clientId, timeSpent || 0, location || '');

  res.json({ ok: true });
});

// --- Reading stats: get stats for a book -----------------------------------
router.get('/:id/stats/:clientId', async (req, res) => {
  const row = await db.prepare(
    `SELECT SUM(time_spent) as total_time, location
     FROM reading_stats WHERE book_id = ? AND client_id = ?
     GROUP BY client_id`
  ).get(req.params.id, req.params.clientId);
  res.json({
    totalTime: row ? row.total_time : 0,
    lastLocation: row ? row.location : ''
  });
});

// --- Reviews + replies ------------------------------------------------------

const REVIEW_MAX = 2000;
const REPLY_MAX = 1000;

async function loadReviews(bookId) {
  const reviews = await db.prepare(
    `SELECT id, book_id, user_id, user_name, user_avatar, rating, body, created_at, updated_at
     FROM reviews WHERE book_id = ? ORDER BY created_at DESC`
  ).all(bookId);

  const replies = await db.prepare(
    `SELECT rr.id, rr.review_id, rr.user_id, rr.user_name, rr.user_avatar, rr.body, rr.created_at
     FROM review_replies rr
     JOIN reviews r ON r.id = rr.review_id
     WHERE r.book_id = ? ORDER BY rr.created_at ASC`
  ).all(bookId);

  return reviews.map((r) => ({
    ...r,
    replies: replies.filter((p) => p.review_id === r.id),
  }));
}

router.get('/:id/reviews', async (req, res) => {
  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found.' });
  res.json(await loadReviews(req.params.id));
});

// Create or update the signed-in reader's review for a book.
router.post('/:id/reviews', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to write a review.' });
  }
  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
  if (!body) return res.status(400).json({ error: 'Please write something before posting.' });
  if (body.length > REVIEW_MAX) {
    return res.status(400).json({ error: `Reviews can be at most ${REVIEW_MAX} characters.` });
  }

  let rating = req.body.rating === undefined || req.body.rating === null || req.body.rating === ''
    ? null
    : parseInt(req.body.rating, 10);
  if (rating !== null && (isNaN(rating) || rating < 1 || rating > 5)) rating = null;

  const id = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO reviews (id, book_id, user_id, user_name, user_avatar, rating, body)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id, user_id) DO UPDATE SET
       body = excluded.body,
       rating = excluded.rating,
       user_name = excluded.user_name,
       user_avatar = excluded.user_avatar,
       updated_at = datetime('now')`
  ).run(
    id,
    req.params.id,
    req.user.id,
    req.user.username,
    req.user.avatar_url || '',
    rating,
    body
  );

  // Keep the book's star rating in sync with the review rating.
  if (rating !== null) {
    await db.prepare(
      `INSERT INTO ratings (id, book_id, client_id, rating)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(book_id, client_id) DO UPDATE SET rating = excluded.rating, created_at = datetime('now')`
    ).run(crypto.randomUUID(), req.params.id, req.user.id, rating);
  }

  res.status(201).json({ ok: true, reviews: await loadReviews(req.params.id) });
});

// Reply to a review.
router.post('/:id/reviews/:reviewId/replies', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to reply to a review.' });
  }

  const review = await db.prepare(
    `SELECT id FROM reviews WHERE id = ? AND book_id = ?`
  ).get(req.params.reviewId, req.params.id);
  if (!review) return res.status(404).json({ error: 'Review not found.' });

  const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
  if (!body) return res.status(400).json({ error: 'Please write a reply first.' });
  if (body.length > REPLY_MAX) {
    return res.status(400).json({ error: `Replies can be at most ${REPLY_MAX} characters.` });
  }

  await db.prepare(
    `INSERT INTO review_replies (id, review_id, user_id, user_name, user_avatar, body)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    crypto.randomUUID(),
    req.params.reviewId,
    req.user.id,
    req.user.username,
    req.user.avatar_url || '',
    body
  );

  res.status(201).json({ ok: true, reviews: await loadReviews(req.params.id) });
});

// Delete your own review (and its replies).
router.delete('/:id/reviews/:reviewId', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Please sign in to manage your review.' });
  }
  const review = await db.prepare(
    `SELECT id, user_id FROM reviews WHERE id = ? AND book_id = ?`
  ).get(req.params.reviewId, req.params.id);
  if (!review) return res.status(404).json({ error: 'Review not found.' });
  if (review.user_id !== req.user.id) {
    return res.status(403).json({ error: 'You can only delete your own review.' });
  }

  await db.prepare(`DELETE FROM review_replies WHERE review_id = ?`).run(review.id);
  await db.prepare(`DELETE FROM reviews WHERE id = ?`).run(review.id);
  res.json({ ok: true, reviews: await loadReviews(req.params.id) });
});

// --- Books by a specific user ---------------------------------------------
router.get('/by-user/:userId', async (req, res) => {
  const rows = await db.prepare(
    `SELECT id, title, author, format, genres, created_at FROM books WHERE uploader_id = ? AND status = 'visible' ORDER BY created_at DESC`
  ).all(req.params.userId);
  res.json(rows);
});

// --- Genre breakdown for a user -------------------------------------------
router.get('/genre-stats/:userId', async (req, res) => {
  const rows = await db.prepare(
    `SELECT genres FROM books WHERE uploader_id = ? AND status = 'visible'`
  ).all(req.params.userId);

  const counts = {};
  rows.forEach(row => {
    try {
      const arr = JSON.parse(row.genres || '[]');
      if (Array.isArray(arr)) {
        arr.forEach(g => {
          const key = g.trim().toLowerCase();
          if (key) counts[key] = (counts[key] || 0) + 1;
        });
      }
    } catch {}
  });

  // Sort by count descending
  const sorted = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .map(([genre, count]) => ({ genre, count }));

  res.json(sorted);
});

// --- Trending books (top N most-read) -------------------------------------
router.get('/trending', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 10, 30);
  const rows = await db.prepare(`
    SELECT b.id, b.title, b.author, b.format, b.genres,
           COUNT(rp.id) as read_count
    FROM books b
    LEFT JOIN reading_progress rp ON rp.book_id = b.id
    WHERE b.status = 'visible'
    GROUP BY b.id
    ORDER BY read_count DESC, b.created_at DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});

// --- Recommendations: books in genres the current user reads most ----------
router.get('/recommended', async (req, res) => {
  const clientId = req.query.clientId;
  const limit = Math.min(parseInt(req.query.limit, 10) || 8, 20);

  let topGenres = [];
  if (req.user) {
    topGenres = await db.prepare(`
      SELECT b.genres, COUNT(rp.id) as read_count
      FROM reading_progress rp
      JOIN books b ON b.id = rp.book_id
      WHERE rp.client_id = ?
      GROUP BY b.id
      ORDER BY read_count DESC
    `).all(clientId || req.user.id);
  } else if (clientId) {
    topGenres = await db.prepare(`
      SELECT b.genres, COUNT(rp.id) as read_count
      FROM reading_progress rp
      JOIN books b ON b.id = rp.book_id
      WHERE rp.client_id = ?
      GROUP BY b.id
      ORDER BY read_count DESC
    `).all(clientId);
  }

  const genreCounts = {};
  topGenres.forEach(row => {
    try {
      const arr = JSON.parse(row.genres || '[]');
      if (Array.isArray(arr)) {
        arr.forEach(g => {
          const key = g.trim().toLowerCase();
          if (key) genreCounts[key] = (genreCounts[key] || 0) + 1;
        });
      }
    } catch {}
  });

  const sortedGenres = Object.entries(genreCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([g]) => g);

  if (!sortedGenres.length) {
    const rows = await db.prepare(`
      SELECT * FROM books WHERE status = 'visible'
      ORDER BY created_at DESC LIMIT ?
    `).all(limit);
    return res.json({ genres: [], books: rows });
  }

  const likeClauses = sortedGenres.map(() => `genres LIKE ?`).join(' OR ');
  const likeParams = sortedGenres.map(g => `%"${g}"%`);

  const rows = await db.prepare(`
    SELECT * FROM books
    WHERE status = 'visible' AND (${likeClauses})
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...likeParams, limit);

  res.json({ genres: sortedGenres, books: rows });
});

// --- Highly rated books ---------------------------------------------------
router.get('/highly-rated', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 10, 30);
  const rows = await db.prepare(`
    SELECT b.*, ROUND(AVG(r.rating), 1) as avg_rating, COUNT(r.id) as total_ratings
    FROM books b
    JOIN ratings r ON r.book_id = b.id
    WHERE b.status = 'visible'
    GROUP BY b.id
    HAVING total_ratings >= 1
    ORDER BY avg_rating DESC, total_ratings DESC
    LIMIT ?
  `).all(limit);
  res.json(rows);
});

// --- Rating: submit a rating (1-5 stars) ----------------------------------
router.post('/:id/rate', async (req, res) => {
  const { rating, clientId } = req.body;
  const bookId = req.params.id;

  if (!rating || rating < 1 || rating > 5) {
    return res.status(400).json({ error: 'Rating must be between 1 and 5.' });
  }

  if (!clientId) {
    return res.status(400).json({ error: 'Client ID is required.' });
  }

  const book = await db.prepare(`SELECT id FROM books WHERE id = ?`).get(bookId);
  if (!book) return res.status(404).json({ error: 'Book not found.' });

  const ratingId = crypto.randomUUID();
  await db.prepare(
    `INSERT INTO ratings (id, book_id, client_id, rating)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(book_id, client_id) DO UPDATE SET rating = excluded.rating, created_at = datetime('now')`
  ).run(ratingId, bookId, clientId, Math.round(rating));

  // Return updated average
  const stats = await db.prepare(
    `SELECT ROUND(AVG(rating), 1) as avg_rating, COUNT(*) as total
     FROM ratings WHERE book_id = ?`
  ).get(bookId);

  res.json({ ok: true, avgRating: (stats && stats.avg_rating) || 0, totalRatings: (stats && stats.total) || 0 });
});

// --- Rating: get average for a book ----------------------------------------
router.get('/:id/rating', async (req, res) => {
  const bookId = req.params.id;
  const stats = await db.prepare(
    `SELECT ROUND(AVG(rating), 1) as avg_rating, COUNT(*) as total
     FROM ratings WHERE book_id = ?`
  ).get(bookId);

  const userRating = req.query.clientId
    ? await db.prepare(`SELECT rating FROM ratings WHERE book_id = ? AND client_id = ?`).get(bookId, req.query.clientId)
    : null;

  res.json({
    avgRating: (stats && stats.avg_rating) || 0,
    totalRatings: (stats && stats.total) || 0,
    userRating: userRating ? userRating.rating : null
  });
});

// --- Rating: get average for multiple books (for grid display) ------------
router.post('/ratings-batch', async (req, res) => {
  const { bookIds, clientId } = req.body;
  if (!Array.isArray(bookIds) || !bookIds.length) return res.json({});

  const placeholders = bookIds.map(() => '?').join(',');
  const rows = await db.prepare(`
    SELECT book_id, ROUND(AVG(rating), 1) as avg_rating, COUNT(*) as total
    FROM ratings WHERE book_id IN (${placeholders})
    GROUP BY book_id
  `).all(...bookIds);

  const result = {};
  rows.forEach(r => {
    result[r.book_id] = { avgRating: r.avg_rating, totalRatings: r.total };
  });

  res.json(result);
});

// --- Get single book (MUST be after all named routes) ---------------------
router.get('/:id', async (req, res) => {
  const book = await db.prepare(`SELECT * FROM books WHERE id = ?`).get(req.params.id);
  if (!book) return res.status(404).json({ error: 'Book not found.' });
  res.json(book);
});

module.exports = router;
