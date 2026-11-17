// Visual theme switch (docs/146 U-25). The calm theme is the default; setting
// localStorage["my-mate.ui-theme"] to "classic" brings back the previous look.
// A classic (non-module) script so the choice applies before the first paint.
(function applyUiTheme() {
  var theme = "calm";
  try {
    if (window.localStorage.getItem("my-mate.ui-theme") === "classic") theme = "classic";
  } catch (error) {
    // Storage can be unavailable; the default theme still applies.
  }
  document.documentElement.setAttribute("data-ui-theme", theme);
})();
