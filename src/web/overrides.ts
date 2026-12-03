export const OVERRIDES_SCRIPT_PATH = "/assets/overrides.js";

/** The tag of the pages whose optional rows show only once set: the Factory and Models tabs. */
export const OVERRIDES_SCRIPT_TAG = `<script src="${OVERRIDES_SCRIPT_PATH}" defer></script>`;

/**
 * Shows only the optional rows that are set. On the Factory tab these are the
 * reserve overrides: it hides each row marked `data-unset` and shows the select
 * that adds one back; picking a row shows it and puts the cursor in it. On the
 * Models tab they are the coding jobs' backups: an unset backup hides and its
 * Add row (`data-adder`) shows; Add shows the backup again. Each row's Remove
 * clears its fields, which saving then clears in the config, hides the row, and
 * offers it again. A backup's selects go back to None and its provider tells
 * its row, so the model and effort follow. The form hears an input event so its
 * save bar counts the change. Without scripts every row shows, as the server
 * sends it.
 */
export const OVERRIDES_SCRIPT = `(function () {
  var select = document.querySelector("select[data-add-override]");

  function changed(form) {
    if (form) form.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function show(id, on) {
    var node = id ? document.getElementById(id) : null;
    if (node) node.hidden = !on;
  }

  var rows = document.querySelectorAll("tr[id^=override-]");
  for (var i = 0; i < rows.length; i++) {
    (function (row) {
      var remove = row.querySelector("button[data-remove-override]");
      if (!remove || !select) return;
      remove.hidden = false;
      remove.addEventListener("click", function () {
        var inputs = row.querySelectorAll("input");
        for (var j = 0; j < inputs.length; j++) inputs[j].value = "";
        row.hidden = true;
        row.setAttribute("data-unset", "");
        var option = document.createElement("option");
        option.value = row.id;
        option.textContent = row.querySelector(".title").textContent;
        select.appendChild(option);
        changed(select.form);
      });
    })(rows[i]);
  }

  var unset = document.querySelectorAll("tr[data-unset]");
  for (var k = 0; k < unset.length; k++) unset[k].hidden = true;
  if (select) {
    select.hidden = false;
    select.addEventListener("change", function () {
      var row = select.value ? document.getElementById(select.value) : null;
      if (row) {
        row.hidden = false;
        row.removeAttribute("data-unset");
        select.remove(select.selectedIndex);
        var first = row.querySelector("input");
        if (first) first.focus();
      }
      select.value = "";
    });
  }

  var backups = document.querySelectorAll("[data-backup]");
  for (var b = 0; b < backups.length; b++) {
    (function (row) {
      var adder = row.getAttribute("data-adder");
      var off = row.hasAttribute("data-unset");
      row.hidden = off;
      show(adder, off);
      var remove = row.querySelector("button[data-remove-override]");
      if (!remove) return;
      remove.hidden = false;
      remove.addEventListener("click", function () {
        var selects = row.querySelectorAll("select");
        for (var s = 0; s < selects.length; s++) selects[s].value = "";
        if (selects.length > 0) selects[0].dispatchEvent(new Event("change", { bubbles: true }));
        row.hidden = true;
        row.setAttribute("data-unset", "");
        show(adder, true);
      });
    })(backups[b]);
  }

  var adds = document.querySelectorAll("button[data-add-row]");
  for (var a = 0; a < adds.length; a++) {
    (function (button) {
      button.addEventListener("click", function () {
        var row = document.getElementById(button.getAttribute("data-add-row"));
        if (!row) return;
        row.hidden = false;
        row.removeAttribute("data-unset");
        show(row.getAttribute("data-adder"), false);
        var first = row.querySelector("select");
        if (first) first.focus();
      });
    })(adds[a]);
  }
})();
`;
