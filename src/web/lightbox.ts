/** The size of the host's "Image unavailable" placeholder, which the script uses to find it. */
export const PLACEHOLDER_SIZE = { width: 160, height: 120 };

export const LIGHTBOX_SCRIPT_PATH = "/assets/lightbox.js";

/** The tag a page with an Evidence row carries so a screenshot tile opens in a popup. */
export const LIGHTBOX_SCRIPT_TAG = `<script src="${LIGHTBOX_SCRIPT_PATH}" defer></script>`;

/**
 * Opens a screenshot tile (an `a[data-shot]`) in a popup over the page instead
 * of a new tab, with its `data-title`, its `data-label` badge, its position
 * among the tiles, and Previous and Next controls that wrap. The arrow keys
 * step, and Escape, the close button, or a click outside the image closes it
 * and puts focus back on the tile that opened it. A tile whose image the host
 * could not fetch opens nothing and is skipped. The popup lives outside the
 * page's regions and remembers tiles by address, so a live refresh or a
 * refilled Evidence row does not close it or lose its place. A click with a
 * modifier key, a browser without popovers, or a page without scripts keeps
 * the tile's link to the full-size image.
 */
export const LIGHTBOX_SCRIPT = `(function () {
  var PLACEHOLDER_WIDTH = ${String(PLACEHOLDER_SIZE.width)};
  var PLACEHOLDER_HEIGHT = ${String(PLACEHOLDER_SIZE.height)};
  var box = null;
  var view = {};
  var isOpen = false;
  var shown = null;
  var opener = null;
  var token = 0;
  var checks = {};
  var missing = {};

  function tiles() {
    return Array.prototype.slice.call(document.querySelectorAll("a[data-shot]"));
  }

  function address(tile) {
    return tile.getAttribute("href");
  }

  function indexOf(list, href) {
    for (var i = 0; i < list.length; i++) if (address(list[i]) === href) return i;
    return -1;
  }

  function loaded(img) {
    if (!img) return Promise.resolve(false);
    if (img.complete) return Promise.resolve(img.naturalWidth > 0);
    return new Promise(function (resolve) {
      img.addEventListener("load", function () {
        resolve(true);
      });
      img.addEventListener("error", function () {
        resolve(false);
      });
    });
  }

  // Whether the tile shows a real screenshot. Only an image the placeholder's size is asked
  // about, and the host marks its placeholder, so a screenshot that size still opens.
  function available(tile) {
    var href = address(tile);
    if (!checks[href]) {
      var img = tile.querySelector("img");
      checks[href] = loaded(img)
        .then(function (ok) {
          if (!ok) return false;
          if (img.naturalWidth !== PLACEHOLDER_WIDTH || img.naturalHeight !== PLACEHOLDER_HEIGHT) return true;
          return fetch(href, { credentials: "same-origin" }).then(
            function (response) {
              return response.headers.get("x-evidence") !== "unavailable";
            },
            function () {
              return true;
            },
          );
        })
        .then(function (ok) {
          if (!ok) missing[href] = true;
          return ok;
        });
    }
    return checks[href];
  }

  function part(tag, className, parent) {
    var node = document.createElement(tag);
    node.className = className;
    parent.appendChild(node);
    return node;
  }

  function button(className, text, label, parent, action) {
    var node = part("button", className, parent);
    node.setAttribute("type", "button");
    node.textContent = text;
    if (label) node.setAttribute("aria-label", label);
    node.addEventListener("click", action);
    return node;
  }

  function build() {
    if (box) return box;
    box = document.createElement("div");
    box.className = "lightbox";
    box.setAttribute("popover", "manual");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-labelledby", "lb-title");
    var head = part("div", "lb-head", box);
    var caption = part("div", "lb-caption", head);
    view.badge = part("span", "shot-label", caption);
    view.title = part("span", "lb-title", caption);
    view.title.setAttribute("id", "lb-title");
    view.close = button("lb-close", "Close", "", head, close);
    view.stage = part("div", "lb-stage", box);
    view.image = part("img", "lb-img", view.stage);
    var foot = part("div", "lb-foot", box);
    button("lb-prev", "< Previous", "Previous screenshot", foot, function () {
      step(-1);
    });
    view.position = part("span", "lb-pos", foot);
    view.position.setAttribute("aria-live", "polite");
    button("lb-next", "Next >", "Next screenshot", foot, function () {
      step(1);
    });
    box.addEventListener("click", function (event) {
      if (event.target === box || event.target === view.stage) close();
    });
    document.body.appendChild(box);
    return box;
  }

  function place() {
    var list = tiles().filter(function (tile) {
      return !missing[address(tile)];
    });
    var at = indexOf(list, shown);
    if (at >= 0) view.position.textContent = String(at + 1) + " of " + String(list.length);
  }

  function show(tile) {
    var title = tile.getAttribute("data-title") || "Screenshot";
    var label = tile.getAttribute("data-label");
    shown = address(tile);
    view.image.setAttribute("src", shown);
    view.image.setAttribute("alt", title);
    view.title.textContent = title;
    view.badge.hidden = label !== "before" && label !== "after";
    view.badge.className = view.badge.hidden ? "shot-label" : "shot-label " + label;
    view.badge.textContent = label === "before" ? "Before" : label === "after" ? "After" : "";
    place();
  }

  function open(tile) {
    var mine = ++token;
    available(tile).then(function (ok) {
      if (!ok || mine !== token) return;
      build();
      show(tile);
      if (!isOpen) {
        opener = address(tile);
        box.showPopover();
        isOpen = true;
        view.close.focus();
        // The position counts only real screenshots, so every tile is checked now, not when stepping reaches it.
        tiles().forEach(function (other) {
          available(other).then(function (real) {
            if (!real && isOpen) place();
          });
        });
      }
    });
  }

  function step(direction) {
    if (!isOpen) return;
    var list = tiles();
    var count = list.length;
    var at = indexOf(list, shown);
    if (at < 0) at = direction > 0 ? -1 : 0;
    var mine = ++token;
    function attempt(n) {
      if (n > count) return;
      var tile = list[(((at + direction * n) % count) + count) % count];
      available(tile).then(function (ok) {
        if (mine !== token || !isOpen) return;
        if (ok) show(tile);
        else attempt(n + 1);
      });
    }
    attempt(1);
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    token++;
    try {
      box.hidePopover();
    } catch (e) {
      // Already hidden.
    }
    // The tile may be a new node after a refresh; the address finds it.
    var list = tiles();
    var at = indexOf(list, opener);
    if (at >= 0) list[at].focus();
  }

  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var target = event.target;
    var tile = target && target.closest ? target.closest("a[data-shot]") : null;
    if (!tile || typeof document.body.showPopover !== "function") return;
    event.preventDefault();
    open(tile);
  });

  document.addEventListener("keydown", function (event) {
    if (!isOpen) return;
    if (event.key === "Escape") close();
    else if (event.key === "ArrowLeft") step(-1);
    else if (event.key === "ArrowRight") step(1);
    else return;
    event.preventDefault();
  });

  document.addEventListener("hephaestus:live-swap", function () {
    if (isOpen) place();
  });
})();
`;
