export const LIVE_SCRIPT_PATH = "/assets/live.js";

/**
 * Refreshes a page that follows live state by fetching it again and swapping
 * in only the regions that changed, so the scroll positions of the page and
 * of the sidebar, open menus, and a field being typed in survive. The page's
 * script tag names the address to fetch and the delay; each fetched page
 * names them again, and a page without the tag ends the polling. When a page
 * script moves the address in place, the next fetch is for that address, and
 * an answer that arrives after the address moved is dropped. Without
 * scripts the page falls back to a meta refresh. A region counts as changed
 * when the server sends something new for it, and after a swap the document
 * gets a "hephaestus:live-swap" event so script-filled sections can restore
 * themselves.
 */
export const LIVE_SCRIPT = `(function () {
  var SELECTOR = "script[data-live-seconds]";
  var REGIONS = ["main", "side"];
  var tag = document.querySelector(SELECTOR);
  if (!tag) return;
  var delay = 0;
  var target = "";
  // The address the target was named for. A page script that moves the address
  // in place, as Triage does when it opens an issue, leaves the target stale.
  var named = "";
  // What the server last sent for each region. Scripts such as the lazy one fill
  // parts of a region after it lands, so the region's own HTML would always differ.
  var served = {};
  for (var r = 0; r < REGIONS.length; r++) {
    var at = document.getElementById(REGIONS[r]);
    if (at) served[REGIONS[r]] = at.innerHTML;
  }

  function read(from) {
    delay = Math.max(1, Number(from.getAttribute("data-live-seconds")) || 5) * 1000;
    target = from.getAttribute("data-live-url") || location.href;
    named = location.href;
  }

  function busy() {
    var el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
    if (document.querySelector("dialog[open]")) return true;
    // A form on its way to the server keeps its pending button until the page leaves.
    if (document.querySelector("form[data-pending]")) return true;
    try {
      return !!document.querySelector(":popover-open");
    } catch (e) {
      return false;
    }
  }

  function swap(region, next) {
    var open = [];
    var before = region.querySelectorAll("details");
    for (var i = 0; i < before.length; i++) if (before[i].open) open.push(i);
    var top = region.scrollTop;
    region.innerHTML = next.innerHTML;
    var after = region.querySelectorAll("details");
    for (var j = 0; j < open.length; j++) if (after[open[j]]) after[open[j]].open = true;
    region.scrollTop = top;
  }

  function show(doc) {
    var x = window.scrollX;
    var y = window.scrollY;
    var swapped = false;
    for (var i = 0; i < REGIONS.length; i++) {
      var region = document.getElementById(REGIONS[i]);
      var next = doc.getElementById(REGIONS[i]);
      if (region && next && served[REGIONS[i]] !== next.innerHTML) {
        swap(region, next);
        served[REGIONS[i]] = next.innerHTML;
        swapped = true;
      }
    }
    // Lets a section a script filled put itself back where the server sent its placeholder.
    if (swapped) document.dispatchEvent(new Event("hephaestus:live-swap"));
    window.scrollTo(x, y);
  }

  function again() {
    setTimeout(poll, delay);
  }

  function poll() {
    if (document.hidden || busy()) return again();
    if (location.href !== named) {
      target = location.href;
      named = location.href;
    }
    var sent = location.href;
    var url = new URL(target, location.href);
    fetch(url.href, { credentials: "same-origin", cache: "no-store" })
      .then(function (response) {
        if (response.redirected && new URL(response.url).pathname !== url.pathname) {
          location.reload();
          return;
        }
        if (!response.ok) return again();
        return response.text().then(function (text) {
          var doc = new DOMParser().parseFromString(text, "text/html");
          if (!doc.getElementById("main")) return again();
          // The address moved while the fetch was out, so its answer is for a page no longer shown.
          if (busy() || location.href !== sent) return again();
          show(doc);
          if (url.href !== location.href && history.replaceState) {
            history.replaceState(null, "", url.pathname + url.search + url.hash);
          }
          var next = doc.querySelector(SELECTOR);
          if (!next) return;
          read(next);
          again();
        });
      })
      .catch(again);
  }

  read(tag);
  again();
})();
`;
