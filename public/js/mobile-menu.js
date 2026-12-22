// Mobile header — profile picture / guest circle next to the + upload button.
// Theme switching lives in the bottom navigation, so there is no overflow menu.
(async function initMobileHeader() {
  const profileSlot = document.getElementById('mobile-profile-slot');
  if (!profileSlot) return;

  // Fetch auth state → render profile pfp or guest circle
  try {
    const res = await fetch('/auth/me');
    const data = await res.json();
    renderAuth(data.user);
  } catch {
    renderAuth(null);
  }

  function renderAuth(user) {
    if (user) {
      // Logged in — show pfp, click opens profile card
      const initials = user.name ? user.name.trim().charAt(0).toUpperCase() : '?';
      profileSlot.innerHTML = user.avatarUrl
        ? `<img src="${escapeHtml(user.avatarUrl)}" alt="Profile" class="mobile-profile-img" />`
        : `<span class="mobile-profile-fallback">${initials}</span>`;
      profileSlot.classList.add('signed-in');
      profileSlot.onclick = () => {
        if (window.showProfileCard) window.showProfileCard(user.id);
      };
    } else {
      // Guest — plain circle, click goes to create account
      profileSlot.innerHTML = `<span class="mobile-profile-guest" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
      </span>`;
      profileSlot.classList.remove('signed-in');
      profileSlot.onclick = () => {
        window.location.href = 'get-started.html';
      };
    }
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }
})();
