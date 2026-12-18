(function () {
  "use strict";

  function showAuthError(message) {
    const wrap = document.getElementById("authBannerWrap");
    const banner = document.getElementById("authBanner");
    if (!wrap || !banner) return;

    banner.textContent = message;
    wrap.hidden = false;
    banner.classList.add("active");
  }

  function clearAuthErrorParam() {
    const params = new URLSearchParams(location.search);
    if (!params.has("auth_error")) return;

    params.delete("auth_error");
    const query = params.toString();
    history.replaceState(
      null,
      "",
      location.pathname + (query ? "?" + query : "") + location.hash
    );
  }

  function applyUser(user) {
    const guest = document.getElementById("guestActions");
    const logged = document.getElementById("userActions");
    if (guest) guest.hidden = true;
    if (logged) logged.hidden = false;

    const nameEl = document.getElementById("userName");
    if (nameEl) {
      nameEl.textContent = user.name || "Пользователь";

      if (user.isAdmin) {
        const ownerTag = document.createElement("span");
        ownerTag.textContent = "Владелец сайта";
        ownerTag.style.cssText =
          "display:block;margin-top:2px;font-size:11px;font-weight:700;color:#ff6b70;";
        nameEl.after(ownerTag);
      }
    }

    const avatar = document.getElementById("userAvatar");
    if (avatar) {
      avatar.src = user.avatar || "img/default-avatar.png";
      avatar.hidden = false;
    }

    const heroLoginBtn = document.getElementById("heroLoginBtn");
    if (heroLoginBtn) heroLoginBtn.hidden = true;

    const heroUserNote = document.getElementById("heroUserNote");
    if (heroUserNote) {
      heroUserNote.hidden = false;
      heroUserNote.textContent =
        "Вы вошли как " + (user.name || "Пользователь");
    }
  }

  async function initAuth() {
    const params = new URLSearchParams(location.search);
    const authError = params.get("auth_error");
    if (authError) {
      showAuthError("Не удалось войти: " + authError);
      clearAuthErrorParam();
    }

    let user = null;
    try {
      const response = await fetch("/api/auth/me");
      if (response.ok) {
        const data = await response.json();
        user = data.user || null;
      }
    } catch {
      // сервер авторизации недоступен
    }

    if (user) applyUser(user);

    window.dispatchEvent(
      new CustomEvent("auth:ready", { detail: { user: user } })
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initAuth);
  } else {
    initAuth();
  }
})();
