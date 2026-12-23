// A new version reaches Cloudflare's servers over a minute or two. Meanwhile a page
// can ask for a script or stylesheet its server doesn't have (it answers with a web
// page instead), and would stay blank or unstyled. Cover it with a short note and
// load again, waiting a little longer each time, for about two minutes in all.
(function () {
  var KEY = 'review-boot-retries';
  var WAITS = [1.5, 3, 5, 10, 15, 25, 30, 30]; // seconds; about two minutes
  var handled = false;

  // The app's stylesheet may be what's missing, so the note carries its own style.
  function cover(text, button) {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', function () { cover(text, button); });
      return;
    }
    var box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;gap:16px;'
      + 'align-items:center;justify-content:center;padding:24px;text-align:center;background:#fff;color:#111;'
      + 'font:15px/1.5 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif';
    var p = document.createElement('p');
    p.style.margin = '0';
    p.textContent = text;
    box.appendChild(p);
    if (button) {
      var b = document.createElement('button');
      b.textContent = 'Reload';
      b.style.cssText = 'font:inherit;padding:10px 20px;border:1px solid #111;border-radius:3px;background:#111;color:#fff;cursor:pointer';
      b.onclick = function () {
        try { sessionStorage.removeItem(KEY); } catch (err) { /* nothing kept */ }
        location.reload();
      };
      box.appendChild(b);
    }
    document.body.appendChild(box);
  }

  window.addEventListener('error', function (e) {
    var el = e.target;
    // Only what the page itself starts with: never a part fetched later, while someone is working.
    var file = el && (el.tagName === 'SCRIPT' ? el.src : el.tagName === 'LINK' && el.rel === 'stylesheet' ? el.href : '');
    if (handled || !file || !/\/assets\//.test(file)) return;
    handled = true;

    var now = Date.now(), n = 0, counted = false;
    try {
      var last = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (last && now - last.at < 60000) n = last.n; // longer ago was another release
      sessionStorage.setItem(KEY, JSON.stringify({ n: n + 1, at: now }));
      counted = true;
    } catch (err) { /* nowhere to count: ask, rather than reload forever */ }
    if (!counted || n >= WAITS.length) {
      cover('This page didn\u2019t load. Check your connection, then try again.', true);
      return;
    }
    cover('Loading the latest version\u2026', false);
    setTimeout(function () { location.reload(); }, WAITS[n] * 1000);
  }, true);
})();
