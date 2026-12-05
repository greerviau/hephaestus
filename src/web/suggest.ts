export const SUGGEST_SCRIPT_PATH = "/assets/suggest.js";

/** The tag of a page with an input that suggests values from a datalist. */
export const SUGGEST_SCRIPT_TAG = `<script src="${SUGGEST_SCRIPT_PATH}" defer></script>`;

/**
 * Shows an input's datalist as the dashboard's own dropdown, which the browser's
 * datalist popup cannot be styled into: the list sits under the input at its
 * width, filters as the owner types, marks the value already in the input, and
 * follows the arrow keys, Enter, and Escape. Escape closes only the list, so a
 * dialog around it stays open. Without scripts the browser shows the datalist.
 */
export const SUGGEST_SCRIPT = `(function () {
  function enhance(input, number) {
    var source = input.list;
    if (!source) return;
    var values = [];
    for (var i = 0; i < source.options.length; i++) values.push(source.options[i].value);

    var wrap = document.createElement("div");
    wrap.className = "suggest";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var box = document.createElement("ul");
    box.className = "suggest-list";
    box.id = (input.id || "suggest") + "-suggestions-" + number;
    box.setAttribute("role", "listbox");
    box.hidden = true;
    wrap.appendChild(box);

    input.removeAttribute("list");
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", box.id);
    input.setAttribute("aria-expanded", "false");

    var shown = [];
    var active = -1;

    function highlight(index) {
      active = index;
      for (var j = 0; j < box.children.length; j++) {
        var item = box.children[j];
        if (j === active) item.setAttribute("data-active", "");
        else item.removeAttribute("data-active");
      }
      var current = box.children[active];
      if (current) {
        input.setAttribute("aria-activedescendant", current.id);
        if (current.scrollIntoView) current.scrollIntoView({ block: "nearest" });
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    }

    function open() {
      var query = input.value.toLowerCase();
      shown = values.filter(function (value) {
        return value.toLowerCase().indexOf(query) !== -1;
      });
      box.textContent = "";
      for (var j = 0; j < shown.length; j++) {
        var item = document.createElement("li");
        item.id = box.id + "-" + j;
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", shown[j] === input.value ? "true" : "false");
        item.textContent = shown[j];
        box.appendChild(item);
      }
      box.hidden = shown.length === 0;
      input.setAttribute("aria-expanded", box.hidden ? "false" : "true");
      highlight(-1);
    }

    function close() {
      box.hidden = true;
      input.setAttribute("aria-expanded", "false");
      highlight(-1);
    }

    function choose(index) {
      if (index < 0 || index >= shown.length) return;
      input.value = shown[index];
      close();
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    input.addEventListener("input", open);
    input.addEventListener("click", function () {
      if (box.hidden) open();
    });
    input.addEventListener("blur", close);
    input.addEventListener("keydown", function (event) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (box.hidden) {
          open();
          if (event.key === "ArrowUp") highlight(shown.length - 1);
          else highlight(0);
          return;
        }
        var next = active + (event.key === "ArrowDown" ? 1 : -1);
        highlight(Math.max(0, Math.min(shown.length - 1, next)));
      } else if (event.key === "Enter") {
        if (box.hidden || active < 0) return;
        event.preventDefault();
        choose(active);
      } else if (event.key === "Escape") {
        if (box.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    // Mousedown keeps the focus in the input, so the list is not closed by blur first.
    box.addEventListener("mousedown", function (event) {
      event.preventDefault();
      var item = event.target && event.target.closest ? event.target.closest("li") : null;
      if (item) choose(Array.prototype.indexOf.call(box.children, item));
    });
    box.addEventListener("mouseover", function (event) {
      var item = event.target && event.target.closest ? event.target.closest("li") : null;
      if (item) highlight(Array.prototype.indexOf.call(box.children, item));
    });
  }

  var inputs = document.querySelectorAll("input[list]");
  for (var k = 0; k < inputs.length; k++) enhance(inputs[k], k);
})();
`;
