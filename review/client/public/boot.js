// Opened in the seconds while a new version goes out, a page can ask for a
// script that has just been replaced, and would stay blank. Load it again
// shortly after, at most three times a minute.
window.addEventListener('error', function (e) {
  var el = e.target;
  if (!el || el.tagName !== 'SCRIPT' || !/\/assets\//.test(el.src)) return;
  var key = 'review-boot-retries', now = Date.now(), tries = [];
  try {
    tries = JSON.parse(sessionStorage.getItem(key) || '[]').filter(function (t) { return now - t < 60000; });
    if (tries.length >= 3) return;
    sessionStorage.setItem(key, JSON.stringify(tries.concat(now)));
  } catch (err) { return; } // nowhere to count: better blank than reloading forever
  setTimeout(function () { location.reload(); }, 1500);
}, true);
