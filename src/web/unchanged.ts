export const UNCHANGED_SCRIPT_PATH = "/assets/unchanged.js";

/** The tag every dashboard page carries, so a save button waits until its form has a change. */
export const UNCHANGED_SCRIPT_TAG = `<script src="${UNCHANGED_SCRIPT_PATH}" defer></script>`;

/**
 * Turns off each button that has `data-unchanged` while its form still holds
 * the values the page was rendered with, and shows the attribute's text as its
 * tooltip. Saving then would create a config version with no changes. Fields
 * named in `data-unchanged-ignore`, such as Deploy now and the message, do not
 * count, since they change nothing in the config. The comparison is with the
 * values in the page's HTML rather than the ones the browser shows at load, so
 * a form the browser refilled after a reload still counts as changed. Without
 * scripts the button stays on, and the server answers an unchanged save.
 * A required field left blank, or holding only spaces, keeps it off too.
 * Buttons a live refresh swaps in are watched the same way. The form's
 * `data-unsaved` line, in its save bar, says how many fields differ and names
 * them by their `data-label`, aria-label, or label, each name once. Discard
 * resets the form, after which the button and the line are checked again.
 */
export const UNCHANGED_SCRIPT = `(function () {
  function fieldState(field, rendered) {
    var type = field.type;
    if (type === "checkbox" || type === "radio") {
      return (rendered ? field.defaultChecked : field.checked) ? field.value : "";
    }
    if (field.options && (type === "select-one" || type === "select-multiple")) {
      var picked = [];
      for (var i = 0; i < field.options.length; i++) {
        var option = field.options[i];
        if (rendered ? option.defaultSelected : option.selected) picked.push(option.value);
      }
      return picked.join("\\n");
    }
    return rendered ? field.defaultValue : field.value;
  }

  function labelOf(field) {
    var own = field.getAttribute ? field.getAttribute("data-label") || field.getAttribute("aria-label") : null;
    if (own) return own;
    if (field.labels && field.labels.length > 0) return field.labels[0].textContent.trim();
    return field.name;
  }

  function changedLabels(form, ignored) {
    var names = [];
    for (var i = 0; i < form.elements.length; i++) {
      var field = form.elements[i];
      if (!field.name || field.disabled || ignored.indexOf(field.name) !== -1) continue;
      if (field.type === "submit" || field.type === "button" || field.type === "reset") continue;
      if (fieldState(field, true) === fieldState(field, false)) continue;
      var name = labelOf(field);
      if (names.indexOf(name) === -1) names.push(name);
    }
    return names;
  }

  function unsavedText(names) {
    if (names.length === 0) return "";
    return names.length + " unsaved change" + (names.length === 1 ? "" : "s") + ": " + names.join(", ");
  }

  function formState(form, ignored, rendered) {
    var parts = [];
    for (var i = 0; i < form.elements.length; i++) {
      var field = form.elements[i];
      if (!field.name || field.disabled || ignored.indexOf(field.name) !== -1) continue;
      if (field.type === "submit" || field.type === "button" || field.type === "reset") continue;
      parts.push(field.name + "=" + fieldState(field, rendered));
    }
    return JSON.stringify(parts);
  }

  function watch(button) {
    var form = button.form;
    if (!form || button.unchangedWatched) return;
    button.unchangedWatched = true;
    var why = button.getAttribute("data-unchanged");
    var ignored = (button.getAttribute("data-unchanged-ignore") || "").split(" ");
    var ownTitle = button.getAttribute("title");
    var rendered = formState(form, ignored, true);
    var status = form.querySelector ? form.querySelector("[data-unsaved]") : null;

    function blank() {
      for (var i = 0; i < form.elements.length; i++) {
        var field = form.elements[i];
        if (field.required && !field.disabled && typeof field.value === "string" && field.value.trim() === "") return true;
      }
      return false;
    }

    function check() {
      var same = formState(form, ignored, false) === rendered;
      if (status) status.textContent = same ? "" : unsavedText(changedLabels(form, ignored));
      var empty = !same && blank();
      button.disabled = same || empty;
      if (same) button.setAttribute("title", why);
      else if (empty) button.setAttribute("title", "Fill in the required fields first.");
      else if (ownTitle === null) button.removeAttribute("title");
      else button.setAttribute("title", ownTitle);
    }

    form.addEventListener("input", check);
    form.addEventListener("change", check);
    // A reset event comes before the fields go back, so the check waits a turn.
    form.addEventListener("reset", function () {
      setTimeout(check, 0);
    });
    window.addEventListener("pageshow", check);
    check();
  }

  function watchAll() {
    var buttons = document.querySelectorAll("button[data-unchanged]");
    for (var i = 0; i < buttons.length; i++) watch(buttons[i]);
  }

  // A live refresh puts new buttons in the page, such as a save that a finished deploy let back on.
  document.addEventListener("hephaestus:live-swap", watchAll);
  watchAll();
})();
`;
