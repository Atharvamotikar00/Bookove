/* Book detail page: summary, reader reviews and replies. */
const params = new URLSearchParams(window.location.search);
const bookId = params.get('id');

const loadingEl = document.getElementById('book-loading');
const contentEl = document.getElementById('book-detail-content');
const reviewsList = document.getElementById('reviews-list');
const reviewCountEl = document.getElementById('review-count');
const composeEl = document.getElementById('review-compose');
const composeTitleEl = document.getElementById('review-compose-title');
const signinNotice = document.getElementById('review-signin-notice');
const reviewBody = document.getElementById('review-body');
const reviewMsg = document.getElementById('review-msg');
const submitBtn = document.getElementById('review-submit');
const starsWrap = document.getElementById('review-stars');
const clearRatingBtn = document.getElementById('review-clear-rating');

const POP_ART = [
  { bg: '#FF4D4D', ray: '#FF1A1A' },
  { bg: '#FFD700', ray: '#FFC200' },
  { bg: '#00CC66', ray: '#00AA55' },
  { bg: '#3399FF', ray: '#2277DD' },
  { bg: '#FF66CC', ray: '#FF33AA' },
  { bg: '#FF9933', ray: '#FF7700' },
  { bg: '#9966FF', ray: '#7744DD' },
  { bg: '#00CCCC', ray: '#00AAAA' },
];

let currentUser = null;
let currentBook = null;
let reviews = [];
let myReview = null;
let selectedRating = 0;

function popArtFor(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0;
  return POP_ART[Math.abs(hash) % POP_ART.length];
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

function formatDate(value) {
  if (!value) return '';
  // SQLite datetime('now') is UTC but has no timezone marker.
  const iso = /z$|[+-]\d\d:?\d\d$/i.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let value = n;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value < 10 && i > 0 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

function initials(name) {
  return (name || '?').trim().charAt(0).toUpperCase() || '?';
}

async function loadSession() {
  try {
    const res = await fetch('/auth/me');
    const data = await res.json();
    currentUser = data.user || null;
  } catch {
    currentUser = null;
  }
}

function renderStars(rating) {
  if (!rating) return '';
  const filled = '★'.repeat(Math.round(rating));
  const empty = '☆'.repeat(Math.max(0, 5 - Math.round(rating)));
  return `<span class="review-stars-static" aria-label="${Math.round(rating)} out of 5">${filled}${empty}</span>`;
}

function renderBook(book) {
  document.title = `${book.title} — Bookove`;
  document.getElementById('book-title').textContent = book.title;
  document.getElementById('book-author').textContent = book.author || 'Unknown';
  document.getElementById('book-format').textContent = String(book.format || '').toUpperCase();
  document.getElementById('book-cover-label').textContent = book.title;

  const colors = popArtFor(`${book.title}${book.author}`);
  const cover = document.getElementById('book-cover');
  cover.style.background = colors.bg;
  document.getElementById('book-cover-rays').style.background =
    `repeating-conic-gradient(${colors.ray} 0% 25%, transparent 0% 50%) 50%/20px 20px`;

  // Genres
  const genresEl = document.getElementById('book-genres');
  let genres = [];
  try {
    genres = JSON.parse(book.genres || '[]');
  } catch {
    genres = [];
  }
  genresEl.innerHTML = Array.isArray(genres)
    ? genres.map((g) => `<span class="genre-tag">${escapeHtml(g)}</span>`).join('')
    : '';

  // Facts
  const size = formatBytes(book.file_size);
  const added = formatDate(book.created_at);
  document.getElementById('book-size').textContent = size ? `${size}` : '';
  document.getElementById('book-added').textContent = added ? `Added ${added}` : '';
  document.getElementById('book-size').style.display = size ? '' : 'none';
  document.getElementById('book-added').style.display = added ? '' : 'none';

  // Upload tags
  const tags = [];
  if (Number(book.written_by_me)) tags.push('✍️ Written by the uploader');
  if (Number(book.share_with_others)) tags.push('📣 Shared with readers');
  document.getElementById('book-tags').innerHTML = tags
    .map((t) => `<span class="book-tag">${escapeHtml(t)}</span>`)
    .join('');

  // Uploader
  const uploaderEl = document.getElementById('book-uploader');
  if (book.uploader_name) {
    uploaderEl.innerHTML = `Shared by <button type="button" class="uploader-link" data-uploader-id="${escapeHtml(
      book.uploader_id || ''
    )}">${escapeHtml(book.uploader_name)}</button>`;
    uploaderEl.querySelector('.uploader-link').addEventListener('click', (e) => {
      const uid = e.currentTarget.getAttribute('data-uploader-id');
      if (uid && window.showProfileCard) window.showProfileCard(uid);
    });
  } else {
    uploaderEl.textContent = '';
  }

  // Summary
  const summaryEl = document.getElementById('book-summary');
  const description = (book.description || '').trim();
  summaryEl.textContent = description || 'The uploader has not added a summary for this book yet.';
  if (!description) summaryEl.classList.add('book-summary-empty');

  // Actions
  const readBtn = document.getElementById('read-btn');
  readBtn.href = `reader.html?id=${encodeURIComponent(book.id)}`;
  const downloadBtn = document.getElementById('download-btn');
  // ?download=1 makes the server send Content-Disposition: attachment, so the
  // file is saved instead of opened inline by the browser.
  downloadBtn.href = `/api/books/${encodeURIComponent(book.id)}/file?download=1`;
  downloadBtn.setAttribute('download', book.original_filename || 'book');

  // Uploaders can delete their own book from this page.
  const deleteBtn = document.getElementById('delete-book-btn');
  const isOwner = currentUser && book.uploader_id && currentUser.id === book.uploader_id;
  if (deleteBtn && isOwner) {
    deleteBtn.style.display = '';
    deleteBtn.addEventListener('click', async () => {
      if (!confirm(`Delete "${book.title}"? This cannot be undone.`)) return;
      deleteBtn.disabled = true;
      deleteBtn.textContent = 'Deleting…';
      try {
        const res = await fetch(`/api/books/${encodeURIComponent(book.id)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not delete this book.');
        window.location.href = 'index.html';
      } catch (err) {
        deleteBtn.disabled = false;
        deleteBtn.textContent = 'Delete this book';
        alert(err.message || 'Could not delete this book.');
      }
    });
  }
}

async function loadRatingSummary() {
  try {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/rating`);
    const data = await res.json();
    const el = document.getElementById('book-rating-summary');
    if (data.totalRatings > 0) {
      el.textContent = `★ ${data.avgRating} from ${data.totalRatings} reader${data.totalRatings === 1 ? '' : 's'}`;
    } else {
      el.textContent = 'No ratings yet';
    }
  } catch {}
}

function reviewAuthorHtml(review) {
  const avatar = review.user_avatar
    ? `<img src="${escapeHtml(review.user_avatar)}" alt="" class="review-avatar" />`
    : `<span class="review-avatar review-avatar-fallback">${escapeHtml(initials(review.user_name))}</span>`;
  const isMe = currentUser && currentUser.id === review.user_id;
  return `
    <div class="review-head-left">
      ${avatar}
      <div>
        <button type="button" class="review-author-link" data-uploader-id="${escapeHtml(review.user_id)}">
          ${escapeHtml(review.user_name)}${isMe ? ' <span class="review-you">(you)</span>' : ''}
        </button>
        <div class="review-meta">${escapeHtml(formatDate(review.created_at))}</div>
      </div>
    </div>
  `;
}

function repliesHtml(review) {
  if (!review.replies || !review.replies.length) return '';
  return `
    <ul class="review-replies">
      ${review.replies
        .map(
          (reply) => `
        <li class="review-reply">
          <div class="review-reply-head">
            <span class="review-reply-author">${escapeHtml(reply.user_name)}</span>
            <span class="review-meta">${escapeHtml(formatDate(reply.created_at))}</span>
          </div>
          <div class="review-reply-body">${escapeHtml(reply.body)}</div>
        </li>`
        )
        .join('')}
    </ul>
  `;
}

function renderReviews() {
  reviewCountEl.textContent = reviews.length ? `(${reviews.length})` : '';

  myReview = currentUser ? reviews.find((r) => r.user_id === currentUser.id) || null : null;

  if (currentUser) {
    composeEl.style.display = 'block';
    signinNotice.style.display = 'none';
    composeTitleEl.textContent = myReview ? 'Edit your review' : 'Write a review';
    submitBtn.textContent = myReview ? 'Update review' : 'Post review';
    if (!reviewBody.value && myReview) reviewBody.value = myReview.body || '';
    if (!selectedRating) selectedRating = (myReview && myReview.rating) || 0;
  } else {
    composeEl.style.display = 'none';
    signinNotice.style.display = 'block';
  }

  highlightComposeStars(selectedRating);

  if (!reviews.length) {
    reviewsList.innerHTML = '<p class="empty-state">No reviews yet — be the first reader to weigh in.</p>';
    return;
  }

  reviewsList.innerHTML = reviews
    .map((review) => {
      const isMe = currentUser && currentUser.id === review.user_id;
      return `
      <article class="review-card" data-review-id="${escapeHtml(review.id)}">
        <div class="review-head">
          ${reviewAuthorHtml(review)}
          <div class="review-head-right">
            ${renderStars(review.rating)}
            ${isMe ? '<button type="button" class="review-delete" data-review-id="' + escapeHtml(review.id) + '">Delete</button>' : ''}
          </div>
        </div>
        <div class="review-body-text">${escapeHtml(review.body)}</div>
        ${repliesHtml(review)}
        <div class="review-actions">
          <button type="button" class="review-reply-toggle" data-review-id="${escapeHtml(review.id)}">Reply</button>
        </div>
        ${
          currentUser
            ? `<div class="review-reply-form" data-review-id="${escapeHtml(review.id)}" style="display:none;">
                 <textarea class="review-textarea review-reply-input" maxlength="1000" placeholder="Write a reply…"></textarea>
                 <div class="review-compose-footer">
                   <button type="button" class="btn btn-brass review-reply-submit" data-review-id="${escapeHtml(review.id)}">Post reply</button>
                   <button type="button" class="btn btn-ghost review-reply-cancel" data-review-id="${escapeHtml(review.id)}">Cancel</button>
                   <span class="form-msg review-reply-msg"></span>
                 </div>
               </div>`
            : ''
        }
      </article>`;
    })
    .join('');
}

function highlightComposeStars(rating) {
  starsWrap.querySelectorAll('.review-star').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.star) <= rating);
  });
}

async function fetchReviews() {
  try {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}/reviews`);
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

async function loadReviews() {
  reviews = (await fetchReviews()) || [];
  renderReviews();
}

// Keep the list authoritative after a write: use the server's copy when it
// sends one, otherwise re-read it. If the author's own review is somehow
// missing, keep their words on screen instead of silently dropping them.
async function syncReviewsAfterWrite(payload, fallbackReview) {
  const next = Array.isArray(payload) ? payload : null;
  reviews = next || (await fetchReviews()) || [];
  if (currentUser && fallbackReview && !reviews.some((r) => r.user_id === currentUser.id)) {
    reviews.unshift(fallbackReview);
  }
  renderReviews();
  const card = fallbackReview && reviewsList.querySelector(`.review-card[data-review-id="${fallbackReview.id}"]`);
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function postJson(url, payload, method = 'POST') {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

// --- Compose review controls ------------------------------------------------
starsWrap.addEventListener('click', (e) => {
  const starBtn = e.target.closest('.review-star');
  if (starBtn) {
    selectedRating = Number(starBtn.dataset.star);
    highlightComposeStars(selectedRating);
  }
});

clearRatingBtn.addEventListener('click', () => {
  selectedRating = 0;
  highlightComposeStars(selectedRating);
});

submitBtn.addEventListener('click', async () => {
  const body = reviewBody.value.trim();
  reviewMsg.className = 'form-msg';
  if (!body) {
    reviewMsg.textContent = 'Please write something before posting.';
    reviewMsg.className = 'form-msg error';
    return;
  }

  submitBtn.disabled = true;
  const label = submitBtn.textContent;
  submitBtn.textContent = 'Posting…';
  try {
    const data = await postJson(`/api/books/${encodeURIComponent(bookId)}/reviews`, {
      body,
      rating: selectedRating || null,
    });
    await syncReviewsAfterWrite(data.reviews, {
      id: (myReview && myReview.id) || `pending-${Date.now()}`,
      book_id: bookId,
      user_id: currentUser.id,
      user_name: currentUser.username || currentUser.name || 'You',
      user_avatar: currentUser.avatarUrl || '',
      rating: selectedRating || null,
      body,
      created_at: new Date().toISOString(),
      replies: (myReview && myReview.replies) || [],
    });
    reviewMsg.textContent = 'Thanks — your review is live.';
    reviewMsg.className = 'form-msg success';
    loadRatingSummary();
  } catch (err) {
    reviewMsg.textContent = err.message || 'Could not post your review.';
    reviewMsg.className = 'form-msg error';
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = label;
  }
});

// --- Review list interactions (delegated) -----------------------------------
reviewsList.addEventListener('click', async (e) => {
  const authorLink = e.target.closest('.review-author-link');
  if (authorLink) {
    const uid = authorLink.getAttribute('data-uploader-id');
    if (uid && window.showProfileCard) window.showProfileCard(uid);
    return;
  }

  const replyToggle = e.target.closest('.review-reply-toggle');
  if (replyToggle) {
    const reviewId = replyToggle.dataset.reviewId;
    const form = reviewsList.querySelector(`.review-reply-form[data-review-id="${reviewId}"]`);
    if (form) {
      const showing = form.style.display !== 'none';
      form.style.display = showing ? 'none' : 'block';
      replyToggle.textContent = showing ? 'Reply' : 'Cancel reply';
      if (!showing) form.querySelector('textarea').focus();
    }
    return;
  }

  const cancel = e.target.closest('.review-reply-cancel');
  if (cancel) {
    const form = cancel.closest('.review-reply-form');
    const toggle = reviewsList.querySelector(`.review-reply-toggle[data-review-id="${cancel.dataset.reviewId}"]`);
    form.style.display = 'none';
    form.querySelector('textarea').value = '';
    if (toggle) toggle.textContent = 'Reply';
    return;
  }

  const replySubmit = e.target.closest('.review-reply-submit');
  if (replySubmit) {
    const reviewId = replySubmit.dataset.reviewId;
    const form = replySubmit.closest('.review-reply-form');
    const textarea = form.querySelector('textarea');
    const msg = form.querySelector('.review-reply-msg');
    const body = textarea.value.trim();

    if (!body) {
      msg.textContent = 'Write a reply first.';
      msg.className = 'form-msg error';
      return;
    }

    replySubmit.disabled = true;
    const label = replySubmit.textContent;
    replySubmit.textContent = 'Posting…';
    try {
      const data = await postJson(
        `/api/books/${encodeURIComponent(bookId)}/reviews/${encodeURIComponent(reviewId)}/replies`,
        { body }
      );
      await syncReviewsAfterWrite(data.reviews);
    } catch (err) {
      msg.textContent = err.message || 'Could not post your reply.';
      msg.className = 'form-msg error';
      replySubmit.disabled = false;
      replySubmit.textContent = label;
    }
    return;
  }

  const del = e.target.closest('.review-delete');
  if (del) {
    if (!confirm('Delete your review? This cannot be undone.')) return;
    try {
      const data = await postJson(
        `/api/books/${encodeURIComponent(bookId)}/reviews/${encodeURIComponent(del.dataset.reviewId)}`,
        null,
        'DELETE'
      );
      reviewBody.value = '';
      selectedRating = 0;
      await syncReviewsAfterWrite(data.reviews);
      loadRatingSummary();
    } catch (err) {
      alert(err.message || 'Could not delete your review.');
    }
  }
});

// --- Init -------------------------------------------------------------------
(async function init() {
  if (!bookId) {
    loadingEl.textContent = 'No book specified.';
    return;
  }

  await loadSession();

  try {
    const res = await fetch(`/api/books/${encodeURIComponent(bookId)}`);
    if (!res.ok) throw new Error();
    currentBook = await res.json();
  } catch {
    loadingEl.textContent = 'This book could not be found. It may have been removed.';
    return;
  }

  renderBook(currentBook);
  loadingEl.style.display = 'none';
  contentEl.style.display = 'block';

  loadRatingSummary();
  loadReviews();
})();
