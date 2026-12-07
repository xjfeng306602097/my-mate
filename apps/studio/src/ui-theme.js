// Visual theme & color-scheme bootstrap (classic non-module script in <head>
// so the resolved theme applies synchronously before the first paint with zero
// light/dark flash).
//
// - data-ui-theme: "calm" (default) or "classic" (localStorage["my-mate.ui-theme"])
// - data-color-scheme: "light" or "dark"
// - data-color-scheme-pref: "system" (default) | "light" | "dark"
//   (localStorage["my-mate.color-scheme"])
(function applyUiTheme() {
  var THEME_KEY = "my-mate.ui-theme";
  var SCHEME_KEY = "my-mate.color-scheme";
  var root = document && document.documentElement;
  if (!root || typeof root.setAttribute !== "function") return;

  var theme = "calm";
  var schemePref = "system";
  try {
    if (window.localStorage.getItem(THEME_KEY) === "classic") theme = "classic";
    var storedScheme = window.localStorage.getItem(SCHEME_KEY);
    if (storedScheme === "light" || storedScheme === "dark" || storedScheme === "system") {
      schemePref = storedScheme;
    }
  } catch (error) {
    // Storage can be unavailable; defaults still apply.
  }

  function prefersDark() {
    try {
      return Boolean(
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
      );
    } catch (error) {
      return false;
    }
  }

  function resolveScheme(pref) {
    if (pref === "dark") return "dark";
    if (pref === "light") return "light";
    return prefersDark() ? "dark" : "light";
  }

  function applyColorScheme(pref) {
    var normalized = pref === "light" || pref === "dark" || pref === "system" ? pref : "system";
    var resolved = resolveScheme(normalized);
    schemePref = normalized;
    root.setAttribute("data-color-scheme-pref", normalized);
    root.setAttribute("data-color-scheme", resolved);
    if (root.style) {
      root.style.colorScheme = resolved;
    }
    return resolved;
  }

  root.setAttribute("data-ui-theme", theme);
  applyColorScheme(schemePref);

  var listeners = [];
  function notify(resolved) {
    for (var i = 0; i < listeners.length; i += 1) {
      try {
        listeners[i]({ preference: schemePref, resolved: resolved });
      } catch (error) {
        // Ignore subscriber errors.
      }
    }
  }

  try {
    if (window.matchMedia) {
      var mq = window.matchMedia("(prefers-color-scheme: dark)");
      var onMediaChange = function () {
        if (schemePref === "system") {
          var next = applyColorScheme("system");
          notify(next);
        }
      };
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onMediaChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onMediaChange);
      }
    }
  } catch (error) {
    // Ignore environments without MediaQueryList events.
  }

  try {
    window.__myMateColorScheme = {
      STORAGE_KEY: SCHEME_KEY,
      getPreference: function () {
        return schemePref;
      },
      getResolved: function () {
        return resolveScheme(schemePref);
      },
      setPreference: function (nextPref) {
        var normalized = nextPref === "light" || nextPref === "dark" || nextPref === "system" ? nextPref : "system";
        try {
          window.localStorage.setItem(SCHEME_KEY, normalized);
        } catch (error) {
          // Storage can be unavailable; still apply for the current session.
        }
        var resolved = applyColorScheme(normalized);
        notify(resolved);
        return { preference: normalized, resolved: resolved };
      },
      cyclePreference: function () {
        var order = ["system", "light", "dark"];
        var index = order.indexOf(schemePref);
        var next = order[(index + 1) % order.length];
        return this.setPreference(next);
      },
      subscribe: function (listener) {
        if (typeof listener !== "function") return function () {};
        listeners.push(listener);
        return function () {
          listeners = listeners.filter(function (item) {
            return item !== listener;
          });
        };
      },
    };
  } catch (error) {
    // Read-only global in minimal test harnesses.
  }
})();
