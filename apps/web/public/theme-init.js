(function () {
  // Nordic Navy - Pure White Edition: light only.
  try {
    document.documentElement.setAttribute('data-theme', 'light');
    var head = document.head;
    if (!head) return;
    var themeMeta = document.querySelector('meta[name="theme-color"]');
    if (!themeMeta) {
      themeMeta = document.createElement('meta');
      themeMeta.setAttribute('name', 'theme-color');
      head.appendChild(themeMeta);
    }
    themeMeta.setAttribute('content', '#344D67');
  } catch (e) {
    // Ignore; CSS defaults are already light.
  }
})();
