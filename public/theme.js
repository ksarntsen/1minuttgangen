(function () {
  var STORAGE_KEY = "multGameTheme";
  var mql = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  var boundButtons = [];

  var SUN_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="4"></circle>' +
    '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>' +
    "</svg>";

  var MOON_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"></path>' +
    "</svg>";

  function readSaved() {
    try {
      var val = localStorage.getItem(STORAGE_KEY);
      return val === "light" || val === "dark" ? val : null;
    } catch (e) {
      return null;
    }
  }

  function resolveTheme() {
    var saved = readSaved();
    if (saved) return saved;
    return mql && mql.matches ? "dark" : "light";
  }

  function updateMeta(theme) {
    var color = theme === "dark" ? "#0b1020" : "#f7f6f2";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      if (document.head) document.head.appendChild(meta);
    }
    meta.setAttribute("content", color);
  }

  function syncButtons(theme) {
    var nextLabel = theme === "dark" ? "Bytt til lyst tema" : "Bytt til mørkt tema";
    for (var i = 0; i < boundButtons.length; i++) {
      var btn = boundButtons[i];
      if (!btn) continue;
      btn.innerHTML = theme === "dark" ? SUN_SVG : MOON_SVG;
      btn.setAttribute("aria-label", nextLabel);
      btn.setAttribute("title", nextLabel);
      btn.setAttribute("data-theme-state", theme);
    }
  }

  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    updateMeta(theme);
    syncButtons(theme);
  }

  function toggle() {
    var current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    var next = current === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch (e) {}
    apply(next);
    return next;
  }

  function bindButton(btn) {
    if (!btn) return;
    if (boundButtons.indexOf(btn) === -1) {
      boundButtons.push(btn);
      btn.addEventListener("click", toggle);
    }
    syncButtons(resolveTheme());
  }

  apply(resolveTheme());

  if (mql) {
    var onChange = function () {
      if (!readSaved()) apply(mql.matches ? "dark" : "light");
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
    } else if (typeof mql.addListener === "function") {
      mql.addListener(onChange);
    }
  }

  window.multTheme = {
    get: function () {
      return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    },
    toggle: toggle,
    bindButton: bindButton,
  };
})();
