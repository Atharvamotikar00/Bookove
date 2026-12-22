const form = document.getElementById('upload-form');
const msgEl = document.getElementById('form-msg');
const signedOutNotice = document.getElementById('signed-out-notice');

// On Vercel the function body is capped at 4.5 MB, so larger files go straight
// from the browser to Blob storage. The server tells us which mode is live.
const UPLOAD_MODE = (async () => {
  try {
    const res = await fetch('/api/books/upload-mode');
    if (!res.ok) return { directUpload: false };
    return await res.json();
  } catch {
    return { directUpload: false };
  }
})();

(async function gateOnAuth() {
  try {
    const res = await fetch('/auth/me');
    const data = await res.json();
    if (data.user) {
      form.style.display = 'block';
      document.getElementById('posting-as-name').textContent = data.user.name;
      const avatarWrap = document.getElementById('posting-as-avatar-wrap');
      if (data.user.avatarUrl) {
        avatarWrap.innerHTML = `<img src="${data.user.avatarUrl}" alt="" class="nav-avatar" style="width:28px;height:28px;">`;
      }
    } else {
      signedOutNotice.style.display = 'block';
    }
  } catch {
    signedOutNotice.style.display = 'block';
  }
})();

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  msgEl.textContent = '';
  msgEl.className = 'form-msg';

  const shareWithOthers = document.getElementById('shareWithOthers').checked;
  const writtenByMe = document.getElementById('writtenByMe').checked;

  if (!shareWithOthers) {
    msgEl.textContent = 'Please tick "I would like to share this book with other readers" before uploading.';
    msgEl.className = 'form-msg error';
    return;
  }

  const fileInput = document.getElementById('file');
  if (!fileInput.files.length) {
    msgEl.textContent = 'Please choose a file.';
    msgEl.className = 'form-msg error';
    return;
  }

  const file = fileInput.files[0];
  if (file.size === 0) {
    msgEl.textContent = 'That file appears to be empty.';
    msgEl.className = 'form-msg error';
    return;
  }
  if (file.size > 200 * 1024 * 1024) {
    msgEl.textContent = 'That file is larger than 200MB. Please compress it or split it first.';
    msgEl.className = 'form-msg error';
    return;
  }

  const fields = {
    title: document.getElementById('title').value,
    author: document.getElementById('author').value,
    description: document.getElementById('description').value,
    shareWithOthers: shareWithOthers,
    writtenByMe: writtenByMe,
    genres: document.getElementById('selected-genres').value,
    language: document.getElementById('language').value,
  };

  const mode = await UPLOAD_MODE;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const direct = mode.directUpload && ['pdf', 'epub', 'txt', 'mobi'].includes(ext);

  if (direct && file.size > (mode.maxDirectBytes || 200 * 1024 * 1024)) {
    msgEl.textContent = 'That file is larger than 200MB. Please compress it or split it first.';
    msgEl.className = 'form-msg error';
    return;
  }

  const submitBtn = form.querySelector('button[type="submit"]');
  const originalLabel = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Uploading…';
  msgEl.textContent = 'Uploading your book — this can take a moment for larger files…';
  msgEl.className = 'form-msg';

  if (direct) {
    try {
      const data = await uploadDirect(file, ext, fields, (pct) => {
        msgEl.textContent = pct === null
          ? 'Uploading your book — this can take a moment for larger files…'
          : `Uploading your book… ${pct}%`;
      });
      msgEl.textContent = 'Added! Taking you to the shelf…';
      msgEl.className = 'form-msg success';
      setTimeout(() => { window.location.href = `reader.html?id=${data.id}`; }, 900);
      return;
    } catch (err) {
      msgEl.textContent = err.message || 'Upload failed. Please try again.';
      msgEl.className = 'form-msg error';
      submitBtn.disabled = false;
      submitBtn.textContent = originalLabel;
      return;
    }
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('title', fields.title);
  formData.append('author', fields.author);
  formData.append('description', fields.description);
  formData.append('shareWithOthers', fields.shareWithOthers);
  formData.append('writtenByMe', fields.writtenByMe);
  formData.append('genres', fields.genres);
  formData.append('language', fields.language);

  try {
    const res = await fetch('/api/books/upload', { method: 'POST', body: formData });
    // The server normally replies with JSON, but a proxy/rate-limit page may
    // return plain text or HTML. Handle both so the user sees a real reason.
    const raw = await res.text();
    let data;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { error: raw && raw.length < 300 ? raw.trim() : '' };
    }

    if (!res.ok) {
      if (res.status === 413) throw new Error('That file is too large for the server to accept.');
      throw new Error(data.error || `Upload failed (server returned ${res.status}). Please try again.`);
    }
    if (!data || !data.id) {
      throw new Error('The server did not confirm the upload. Please check your shelf before retrying.');
    }

    msgEl.textContent = 'Added! Taking you to the shelf…';
    msgEl.className = 'form-msg success';
    setTimeout(() => { window.location.href = `reader.html?id=${data.id}`; }, 900);
  } catch (err) {
    const isNetwork = err instanceof TypeError;
    msgEl.textContent = isNetwork
      ? 'Network error while uploading — check your connection and try again.'
      : (err.message || 'Upload failed. Please try again.');
    msgEl.className = 'form-msg error';
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = originalLabel;
  }
});

// --- Direct-to-storage upload (large files) -------------------------------
// The official Blob client SDK is loaded on demand: it keeps the file off our
// function (which Vercel caps at 4.5 MB) and only costs a fetch when used.
async function uploadDirect(file, ext, fields, onProgress) {
  let upload;
  try {
    ({ upload } = await import('https://esm.sh/@vercel/blob@2.8.0/client'));
  } catch {
    throw new Error('Could not load the uploader — check your connection and try again.');
  }

  const pathname = `books/${crypto.randomUUID()}.${ext}`;
  let blob;
  try {
    blob = await upload(pathname, file, {
      access: 'public',
      handleUploadUrl: '/api/books/upload-token',
      clientPayload: JSON.stringify({ format: ext }),
      // Chunked upload: a single request is capped well below our 200MB limit.
      multipart: true,
      onUploadProgress: (event) => onProgress(Math.round(event.percentage)),
    });
  } catch (err) {
    throw new Error(err && err.message ? err.message : 'The upload to storage failed.');
  }

  const res = await fetch('/api/books/upload-complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pathname: blob.pathname, originalFilename: file.name, ...fields }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) {
    throw new Error(data.error || 'The file uploaded but the book could not be saved. Please try again.');
  }
  return data;
}

// --- Genre chip toggle logic ---
const selectedGenresInput = document.getElementById('selected-genres');
let selectedGenres = [];

function updateGenreInput() {
  selectedGenresInput.value = JSON.stringify(selectedGenres);
}

function toggleGenre(genre) {
  const idx = selectedGenres.indexOf(genre);
  if (idx >= 0) {
    selectedGenres.splice(idx, 1);
  } else {
    selectedGenres.push(genre);
  }
  // Update chip visuals
  document.querySelectorAll('.genre-chip').forEach(chip => {
    chip.classList.toggle('active', selectedGenres.includes(chip.dataset.genre));
  });
  updateGenreInput();
}

// Bind chip click handlers
const chipsContainer = document.getElementById('genre-chips');
if (chipsContainer) {
  chipsContainer.addEventListener('click', (e) => {
    const chip = e.target.closest('.genre-chip');
    if (chip) toggleGenre(chip.dataset.genre);
  });
}

// Custom genre add
const addCustomBtn = document.getElementById('add-custom-genre');
const customGenreInput = document.getElementById('custom-genre');
if (addCustomBtn && customGenreInput) {
  addCustomBtn.addEventListener('click', () => {
    const val = customGenreInput.value.trim().toLowerCase();
    if (!val) return;
    if (selectedGenres.includes(val)) {
      customGenreInput.value = '';
      return;
    }
    // Add a new chip button to the container
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'genre-chip active';
    chip.dataset.genre = val;
    chip.textContent = val.charAt(0).toUpperCase() + val.slice(1);
    chipsContainer.appendChild(chip);
    selectedGenres.push(val);
    updateGenreInput();
    customGenreInput.value = '';
  });
  // Also allow Enter key
  customGenreInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addCustomBtn.click();
    }
  });
}
