/**
 * The dark colors. The browser's dark setting applies them unless the owner
 * forced Light, and forced Dark applies them whatever the browser says, so
 * both read the same list.
 */
const DARK = `    color-scheme: dark;
    --bg: #0c0d0d; --panel: #121313; --sunk: #181919;
    --ink: #e8e7e2; --ink-2: #bdbcb5; --muted: #94938c;
    --line: rgba(232,231,226,0.12); --ctl: #7d7c76;
    --accent: #6da7ec; --accent-ink: #0b0b0b; --wash: rgba(109,167,236,0.10);
    --good: #4fc16a; --warn: #e5b045; --crit: #f07a7a; --crit-ink: #0b0b0b;
    --series-1: #3987e5; --series-2: #d95926; --series-3: #199e70; --series-4: #a07ee8; --series-muted: #8a8984;
    --series-5: #d6488f; --series-6: #b8860b; --series-7: #1a9bb0; --series-8: #7d9a2e;
    --grid: #232423; --axis: #3a3b39;
    --add: #12301a; --del: #3a1717;
    --shadow: 0 16px 48px rgba(0,0,0,0.6);`;

/**
 * The dashboard stylesheet. The theme follows the browser's light or dark
 * preference, unless the root's data-theme forces Light or Dark.
 */
export const STYLESHEET = `:root {
  color-scheme: light;
  --bg: #f9f9f7; --panel: #fcfcfb; --sunk: #f0efec;
  --ink: #1b1b1a; --ink-2: #52514e; --muted: #6b6a66;
  --line: rgba(27,27,26,0.13); --ctl: #8a8984;
  --accent: #1c5cab; --accent-ink: #ffffff; --wash: rgba(28,92,171,0.08);
  --good: #006300; --warn: #8a5a00; --crit: #b42e2e; --crit-ink: #ffffff;
  --series-1: #2a78d6; --series-2: #eb6834; --series-3: #12996a; --series-4: #7c52c7; --series-muted: #8a8984;
  --series-5: #c4458a; --series-6: #a87a00; --series-7: #1795a8; --series-8: #6b7f2a;
  --grid: #e6e5df; --axis: #c3c2b7;
  --add: #e3f1e3; --del: #f8e3e1;
  --shadow: 0 16px 48px rgba(0,0,0,0.18);
  --r: 4px;
  --mono: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
${DARK}
  }
}
:root[data-theme="dark"] {
${DARK}
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--bg); color: var(--ink); font: 14px/1.55 var(--mono); font-variant-numeric: tabular-nums; }
a { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px; }
.brand, .nav-group a, .tabs a, .seg a, a.row, a.grid-row, a.btn, .crumbs a, .sec-head a, a.title, .more-link, details.menu .pop a { text-decoration: none; }
.crumbs a:hover, .sec-head a:hover, .more-link:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
[hidden] { display: none !important; }
h1 { font-size: 24px; line-height: 1.25; font-weight: 700; margin: 0; overflow-wrap: anywhere; }
h2 { font-size: 18px; line-height: 1.3; font-weight: 700; margin: 0; }
h3 { font-size: 14px; line-height: 1.4; font-weight: 700; margin: 0; }
p { margin: 0; max-width: 72ch; }
code, pre { font-family: var(--mono); font-size: 13px; }
code { overflow-wrap: anywhere; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.skip { position: absolute; left: 16px; top: -64px; background: var(--panel); padding: 8px 16px; z-index: 50; }
.skip:focus { top: 8px; }
.muted { color: var(--muted); }
.ic { width: 16px; height: 16px; flex: none; }
/* The gap is a margin, so the link's underline stops at its last letter. */
a[target="_blank"] > .ic { margin-left: 4px; vertical-align: -2px; }

/* shell */
.shell { display: grid; grid-template-columns: 232px minmax(0, 1fr); min-height: 100vh; }
/* The sidebar is a popover so the Menu button can open it on a small screen. These rules undo the browser's popover box and keep it in place on a wide one. */
aside.side { position: sticky; inset: 0 auto auto auto; width: auto; height: 100vh; max-height: 100vh; margin: 0; border: 0; padding: 24px 16px; overflow-y: auto; color: inherit; background: transparent; display: flex; flex-direction: column; gap: 24px; align-self: start; }
aside.side::backdrop { display: none; }
.side-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.side-close { display: none; }
/* The logo sits on the wordmark's text-bottom line, which the font puts at the bottom of its descenders, so the anvil lines up with the "p" in any font. */
.brand { display: block; white-space: nowrap; color: var(--ink); font-weight: 700; font-size: 14px; padding: 0 8px; }
.brand img { width: 24px; height: 24px; border-radius: 4px; vertical-align: text-bottom; margin-right: 4px; }
.side-nav { display: grid; gap: 24px; }
.nav-group { display: grid; gap: 2px; }
.nav-label { color: var(--muted); font-size: 12px; padding: 0 8px 4px; }
.nav-group a { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-height: 32px; padding: 4px 8px; border-radius: var(--r); color: var(--ink-2); }
.nav-group a:hover { background: var(--sunk); color: var(--ink); }
.nav-group a[aria-current="page"] { background: var(--wash); color: var(--ink); font-weight: 500; }
.nav-group a[aria-current="page"]::before { content: ">"; color: var(--accent); margin-right: -2px; }
.nav-group a span.lbl { flex: 1; white-space: nowrap; }
.count { font-size: 12px; color: var(--warn); border: 1px solid currentColor; border-radius: 999px; min-width: 22px; padding: 0 6px; text-align: center; line-height: 18px; flex: none; }
.side-foot { margin-top: auto; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; border-top: 1px solid var(--line); padding: 16px 8px 0; font-size: 13px; }
.side-foot .ln { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; min-width: 0; }
.side-foot .ln.end { justify-content: flex-end; }
.side-foot .ln > a { overflow-wrap: anywhere; }
.side-foot form { margin: 0; }
.deploy-status { display: grid; gap: 8px; }
.theme-pick { display: grid; grid-template-columns: repeat(3, 1fr); border: 1px solid var(--ctl); border-radius: var(--r); overflow: hidden; margin: 0; }
.theme-pick button { border: 0; border-radius: 0; min-height: 28px; font-size: 12px; padding: 0; color: var(--ink-2); font-weight: 400; }
.theme-pick button + button { border-left: 1px solid var(--ctl); }
.theme-pick button[aria-pressed="true"] { background: var(--wash); color: var(--ink); font-weight: 600; }
.top { display: none; }
.top .needs { font-size: 12px; color: var(--warn); flex: 1; text-align: right; }
.shell > main { min-width: 0; border-left: 1px solid var(--line); min-height: 100vh; }
main:focus { outline: none; }
.page { max-width: 1120px; padding: 32px 48px 120px; }
.page.wide { max-width: 1360px; }
.crumbs { font-size: 13px; color: var(--muted); margin-bottom: 12px; display: flex; flex-wrap: wrap; gap: 8px; }
.crumbs .cacts { margin-left: auto; }
@media (min-width: 601px) {
  .crumbs:has(.cacts) { position: relative; }
  .crumbs .cacts { position: absolute; right: 0; top: 30px; }
  .crumbs:has(.cacts) + .head .l { padding-right: 56px; }
}
.head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px 24px; margin-bottom: 16px; }
.head .l { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; }
.head .sub { flex-basis: 100%; color: var(--muted); font-size: 13px; margin-top: -8px; max-width: none; }
.head .acts { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
h1 .inum { color: var(--muted); font-weight: 400; text-decoration: none; }
h1 .inum:hover { text-decoration: underline; }
.scope { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); margin: 0; }
.scope select { min-width: 0; max-width: 240px; }
.sec { margin-bottom: 40px; }
.sec-head { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }
.sec-head .n { color: var(--muted); font-weight: 400; margin-left: 8px; font-size: 14px; }
.sec-head .n.you { color: var(--warn); }
.sec-head a, .sec-head .muted { font-size: 13px; }
.sec-head .sec-right { display: flex; flex-wrap: wrap; gap: 4px 16px; justify-content: flex-end; align-items: baseline; font-size: 13px; color: var(--muted); }
.sec-head .r { font-size: 13px; color: var(--muted); }
.sec-head h2 { white-space: nowrap; }
.setup .row.done .title { color: var(--muted); }
.setup .row.done .st { margin-right: 8px; }
.setup .rows + p { padding: 12px 8px 0; }
/* A flex summary drops the space before its time. */
details.fold.notices > summary { display: block; padding-top: 8px; }
details.notices .fold-foot { padding: 8px; }
details.notices .fold-foot button { background: none; border: 0; color: var(--accent); padding: 0; min-height: 0; font-size: 13px; cursor: pointer; }
.ghead { font-size: 12px; color: var(--muted); padding: 16px 8px 4px; border-bottom: 1px solid var(--line); }
.cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 48px; }
.cols .sec { margin-bottom: 0; }
.cols-main { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 48px; align-items: start; }
/* The save bar ends the form, so it sits closer to the section it saves. */
.sec:has(+ .savebar) { margin-bottom: 16px; }
.cols + .sec, .cols { margin-bottom: 40px; }

/* buttons */
button, .btn { font: inherit; font-size: 13px; font-weight: 500; min-height: 32px; padding: 4px 12px; border-radius: var(--r); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 8px; white-space: nowrap; background: transparent; color: var(--ink); border: 1px solid var(--ctl); transition: opacity 120ms ease-out; }
button:hover, .btn:hover { border-color: var(--ink); text-decoration: none; }
button:active, .btn:active { opacity: 0.75; }
.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
.primary:hover { border-color: var(--accent); opacity: 0.9; }
.danger { color: var(--crit); border-color: var(--crit); }
.danger.solid { background: var(--crit); color: var(--crit-ink); }
.link { border: 0; padding: 0 2px; min-height: 24px; color: var(--accent); font-weight: 400; }
.link:hover { text-decoration: underline; text-underline-offset: 3px; }
button[disabled] { opacity: 0.5; cursor: not-allowed; }
/* A pressed button whose form is on its way to the server: it stays readable and turns a ring beside its label. */
button[aria-disabled="true"] { cursor: progress; }
button.pending, button.pending[disabled] { opacity: 0.8; cursor: progress; }
button.pending::after { content: ""; display: inline-block; width: 0.8em; height: 0.8em; margin-left: 8px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; vertical-align: -0.1em; animation: spin 0.8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.icon-btn { min-width: 32px; padding: 4px; }
form.inline { display: inline-flex; margin: 0; }

/* status */
/* The text gives the status its baseline, so it lines up with text beside it; the mark is centred on that line. */
.st { display: inline-flex; align-items: baseline; gap: 6px; font-size: 13px; white-space: nowrap; }
.st .ic, .st .dot { align-self: center; }
.st .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none; margin: 0 4px; }
.t-run { color: var(--accent); } .t-you { color: var(--warn); } .t-wait { color: var(--ink-2); }
.t-done { color: var(--good); } .t-off { color: var(--muted); } .t-bad { color: var(--crit); }
.t-back { color: var(--warn); }
.t-run .dot { animation: pulse 1.6s ease-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 60% { opacity: 0.35; transform: scale(0.6); } }

/* rows */
ul.rows { list-style: none; margin: 0; padding: 0; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 16px; align-items: center; padding: 12px 8px; border-bottom: 1px solid var(--line); }
.row .main, .grid-row .main { min-width: 0; }
.row .title, .grid-row .title { display: block; color: var(--ink); font-weight: 500; overflow-wrap: anywhere; }
.row .title a { color: inherit; text-decoration: none; }
a.title:hover, .row a.title:hover, .row .title a:hover, a.row:hover .title, a.grid-row:hover .title { color: var(--accent); }
a.row:hover .title, a.grid-row:hover .title, a.title:hover { text-decoration: underline; text-underline-offset: 3px; }
.row .subline, .grid-row .subline { display: block; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.row .subline .line { display: block; }
.grid-row .subline .line { display: block; }
/* Browsers break after a hyphen and the subline breaks anywhere, so neither may split a name here. */
.at-spaces { overflow-wrap: normal; }
.at-spaces .nobr { white-space: nowrap; }
.row .subline.oneline { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.row .aside { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; justify-content: flex-end; }
/* Fixed columns keep the provider, model and effort selectors lined up from row to row whatever each shows. */
.row[data-provider-row] .aside { display: grid; grid-template-columns: minmax(0, 112px) minmax(0, 216px) minmax(0, 144px) 56px; gap: 8px 16px; }
.row[data-provider-row] .aside select { width: 100%; min-width: 0; text-overflow: ellipsis; }
.row[data-provider-row] .aside .link { grid-column: 4; justify-self: end; }
.row[data-backup] .main { padding-left: 16px; }
.row[data-backup] .title { font-weight: 400; color: var(--ink-2); }
.row.add-backup { display: block; padding: 8px 8px 8px 24px; }
.row.job .aside input { width: 200px; }
/* The PR's screenshots as a collage of small tiles, capped in height so a long list scrolls instead of pushing History down. */
.row.evidence { align-items: start; }
.shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 8px; max-height: 188px; overflow-y: auto; margin-top: 8px; padding-right: 4px; }
.shots a { display: block; position: relative; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; background: var(--sunk); }
.shots a:hover, .shots a:focus-visible { border-color: var(--accent); }
.shots img { display: block; width: 100%; height: 84px; object-fit: cover; object-position: top left; }
/* A Before or After badge, on a tile and in the popup. The panel background keeps the theme's text colours readable over any screenshot. */
.shot-label { display: inline-block; font-size: 11px; font-weight: 700; line-height: 16px; padding: 0 6px; border: 1px solid currentColor; border-radius: 999px; background: var(--panel); text-transform: uppercase; letter-spacing: 0.04em; }
.shot-label.before { color: var(--warn); }
.shot-label.after { color: var(--good); }
.shots .shot-label { position: absolute; top: 4px; left: 4px; }
/* The screenshot popup: the image fills the window, with its title, badge, position, and controls around it. A click on the dark area closes it. */
.lightbox { position: fixed; inset: 0; width: 100vw; height: 100vh; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; background: rgba(0,0,0,0.92); color: #f4f4f2; }
.lightbox:popover-open { display: flex; flex-direction: column; }
.lb-head, .lb-foot { display: flex; align-items: center; gap: 8px 16px; padding: 12px 16px; }
.lb-head { justify-content: space-between; }
.lb-foot { justify-content: center; }
.lb-caption { display: flex; align-items: center; gap: 8px; min-width: 0; }
.lb-title { min-width: 0; overflow-wrap: anywhere; }
.lb-pos { min-width: 64px; text-align: center; }
.lb-stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; padding: 0 16px; }
.lb-img { display: block; max-width: 100%; max-height: 100%; object-fit: contain; background: var(--panel); }
.lightbox button { background: var(--panel); color: var(--ink); border-color: var(--ctl); flex: none; }
ul.ev-links { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 13px; }
.grid-head, .grid-row { display: grid; grid-template-columns: minmax(0, 1fr) 144px 64px 112px; gap: 4px 16px; align-items: center; padding: 12px 8px; border-bottom: 1px solid var(--line); }
.grid-head { color: var(--muted); font-size: 13px; padding-top: 8px; padding-bottom: 8px; }
a.grid-row:hover, a.row:hover, details.xrow > summary:hover { background: var(--sunk); text-decoration: none; }
a.grid-row, a.row { color: inherit; }
.grid-row .r, .grid-head .r { text-align: right; white-space: nowrap; }
.grid-row .desc { color: var(--ink-2); font-size: 13px; }
.grid-row .c-model { color: var(--muted); font-size: 13px; }
.agents .note { margin-top: 0; color: var(--muted); }
.skills .grid-row > :nth-child(2) { font-size: 13px; }
.projects .c-repo { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.projects .grid-row .c-rule { font-size: 13px; color: var(--ink-2); }
.projects .grid-row .c-acts { display: flex; gap: 8px; justify-content: flex-end; }
.box.line { display: flex; align-items: center; gap: 8px; padding: 8px 12px; }
.box.line > .ic { color: var(--accent); flex: none; }
.box.line .grow { flex: 1 1 auto; min-width: 0; font-size: 13px; }
.more-link { display: inline-block; padding: 12px 8px 0; font-size: 13px; }
.empty { color: var(--ink-2); padding: 24px 8px; }
.calm { display: flex; gap: 8px; align-items: center; color: var(--ink-2); padding: 24px 8px; }
.skel { display: grid; gap: 12px; padding: 24px 8px; }
.skel span { display: block; height: 12px; border-radius: 2px; background: var(--sunk); }
.skel span:nth-child(2) { width: 82%; } .skel span:nth-child(3) { width: 64%; }

/* tabs and filters */
/* An inset shadow draws the bar's line inside its box, under the active underline: a tab pulled over a border would reach past the bar, which scrolls. */
.tabs { display: flex; gap: 24px; box-shadow: inset 0 -1px 0 var(--line); margin-bottom: 16px; overflow-x: auto; overflow-y: hidden; }
.tabs a { padding: 8px 0; color: var(--ink-2); border-bottom: 2px solid transparent; white-space: nowrap; }
.tabs a:hover { color: var(--ink); }
.tabs a:focus-visible { outline-offset: -2px; }
.tabs a[aria-current] { color: var(--ink); border-bottom-color: var(--accent); font-weight: 500; }
.tabs .n { color: var(--muted); margin-left: 6px; font-weight: 400; }
.tabs .n.you { color: var(--warn); }
.tabsel { display: none; }
.strip { display: flex; align-items: center; gap: 8px; border: 1px solid var(--warn); border-radius: var(--r); padding: 8px 12px; font-size: 13px; margin-bottom: 16px; }
.strip .ic { color: var(--warn); }
.strip.info { border-color: var(--accent); }
.strip.info .ic { color: var(--accent); }
.strip .grow { flex: 1; min-width: 0; }
.strip .grow a { margin-left: 8px; white-space: nowrap; }
.show-m, .show-m-i { display: none; }
.nowrap { white-space: nowrap; }
.sm { font-size: 13px; }
.sub-issues a.row { padding-left: 24px; }
.bar { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; justify-content: space-between; margin-bottom: 16px; }
.bar .grp { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; min-width: 0; max-width: 100%; }
.seg { display: inline-flex; flex-wrap: wrap; max-width: 100%; border: 1px solid var(--ctl); border-radius: var(--r); overflow: hidden; }
.seg a { padding: 4px 12px; min-height: 30px; display: inline-flex; align-items: center; color: var(--ink-2); font-size: 13px; }
.seg a:hover { color: var(--ink); }
.seg a:focus-visible { outline-offset: -2px; }
.seg a[aria-current] { background: var(--wash); color: var(--ink); font-weight: 500; }
.seg a + a { border-left: 1px solid var(--ctl); }

/* forms */
select, input[type=text], input[type=number], input[type=password], input[type=url], input[type=search], input[type=email], input[type=file], textarea { font: inherit; font-size: 14px; color: var(--ink); background: var(--panel); border: 1px solid var(--ctl); border-radius: var(--r); min-height: 32px; padding: 4px 8px; max-width: 100%; }
input[type=text], input[type=password], input[type=url], input[type=search], input[type=email], textarea { width: 100%; }
input[type=number] { width: 96px; }
textarea { line-height: 1.5; padding: 8px; resize: vertical; }
.field { display: grid; gap: 4px; min-width: 0; }
.field > label { font-size: 13px; color: var(--ink-2); }
.hint { font-size: 13px; color: var(--muted); }
.err { font-size: 13px; color: var(--crit); display: flex; gap: 6px; align-items: center; }
.form { display: grid; gap: 16px; max-width: 560px; margin: 0; }
.check { display: flex; gap: 8px; align-items: center; font-size: 13px; min-height: 24px; }
.check input { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
.inline-field { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--ink-2); min-width: 0; max-width: 100%; }
.inline-field select { min-width: 0; flex: 1 1 auto; }
fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
legend { padding: 0; font-weight: 700; margin-bottom: 12px; }
/* A fieldset that is a page section gets the section heading's look. */
fieldset.sec > legend { width: 100%; font-size: 18px; line-height: 1.3; padding-bottom: 8px; border-bottom: 1px solid var(--line); margin-bottom: 0; }
/* A section body that is not a list of rows: inset like rows, with room under the heading. */
.sec-body { display: grid; gap: 16px; padding: 16px 8px 0; margin: 0; }
.sec-body .savebar { padding-top: 0; }
.sec-body details.fold { margin-top: 0; }
.sec > details.fold { padding: 0 8px; }
.setting { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 24px; align-items: center; padding: 12px 8px; border-bottom: 1px solid var(--line); }
.setting label { font-weight: 500; }
.setting .hint { display: block; }
.days legend { font-size: 13px; font-weight: 400; color: var(--ink-2); margin-bottom: 4px; }
.day-checks { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-bottom: 4px; }
.choices { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.choices.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.access { display: grid; gap: 12px; }
.access:has(input[name=read_all][value="1"]:checked) .access-list { display: none; }
label.choice { display: grid; grid-template-columns: 16px 1fr; gap: 4px 8px; padding: 12px; border: 1px solid var(--line); border-radius: var(--r); cursor: pointer; align-content: start; }
label.choice:has(input:checked) { border-color: var(--accent); background: var(--wash); }
label.choice input { margin: 3px 0 0; accent-color: var(--accent); }
label.choice strong { font-weight: 700; }
label.choice .hint { grid-column: 2; }
.pick { display: grid; gap: 8px; margin-bottom: 16px; }
.presets { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
a.preset { display: grid; gap: 4px; align-content: start; padding: 12px; border: 1px solid var(--line); border-radius: var(--r); color: var(--ink); text-decoration: none; }
a.preset:hover { border-color: var(--ctl); }
a.preset[aria-current] { border-color: var(--accent); background: var(--wash); }
a.preset strong { font-weight: 700; }
.savebar { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; padding-top: 16px; }
.form.wide { max-width: none; }
input.w-220, textarea.w-220 { width: 220px; }
.savebar.sticky { position: sticky; bottom: 16px; z-index: 3; margin-top: 24px; padding: 12px 16px; gap: 12px 16px; background: var(--panel); border: 1px solid var(--accent); border-radius: var(--r); box-shadow: var(--shadow); font-size: 13px; }
.savebar.sticky .grow { flex: 1 1 160px; min-width: 0; }
.savebar.sticky .grow:empty::before { content: "No unsaved changes"; color: var(--muted); }
input.w-72 { width: 72px; }
textarea.w-240 { width: 240px; }
.grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 40px; }
.schedule { display: flex; flex-wrap: nowrap; align-items: center; gap: 8px; white-space: nowrap; }
.schedule-field { display: grid; gap: 12px; width: 360px; max-width: 100%; }
details.fold.inline { display: inline; margin: 0; }
details.fold.inline > summary { color: var(--accent); min-height: 0; }
details.fold.inline > summary::before { content: none; }
details.fold.inline > .fold-body { display: grid; gap: 4px; max-width: 320px; margin-top: 8px; }
table.form-t { width: 100%; border-collapse: collapse; table-layout: fixed; }
table.form-t col.n { width: 136px; }
table.form-t col.s { width: 120px; }
table.form-t th { text-align: left; font-weight: 400; color: var(--muted); font-size: 13px; padding: 8px; border-bottom: 1px solid var(--line); white-space: nowrap; }
table.form-t td { padding: 12px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; overflow-wrap: anywhere; }
table.form-t .r { text-align: right; }
table.form-t .title { font-weight: 500; }
table.form-t input[type=number] { width: 80px; }
.overrides > .fold-body { padding: 0; }
.add-override { padding: 8px; }
table.form-t + p.note, .overrides p.note { max-width: none; margin-top: 0; }
.research { border: 0; margin: 0; padding: 0; min-width: 0; }
.research legend { font-weight: 500; padding: 12px 8px 0; }
.research .choices { display: grid; grid-template-columns: none; gap: 8px; padding: 12px 8px; border-bottom: 1px solid var(--line); }
.research .choices label { display: grid; grid-template-columns: 16px 140px minmax(0, 1fr); gap: 8px; align-items: baseline; font-size: 13px; }
.research .choices .hint { color: var(--muted); }
.open-risk { display: none; padding: 0 8px; }
.research:has(input[name="research.access"][value="open"]:checked) .open-risk { display: block; }
.row.job .aside input.w-144 { width: 144px; }
.note { font-size: 13px; color: var(--ink-2); padding: 8px; margin: 12px 0 0; }
.repo-row { margin-bottom: 24px; }
.repo-form { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: end; margin: 0; flex: 1 1 auto; }
.repo-form .field { flex: 1 1 240px; max-width: 400px; }
.in-use { margin-bottom: 32px; }
.step { padding: 16px 8px 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.step .field { grid-template-columns: minmax(0, 1fr); }
.step select { width: 100%; }
.checks { display: grid; gap: 8px; padding: 0 8px; }
.checks strong { font-weight: 500; }
.files { min-width: 0; max-width: 100%; }
.files .seg a { border-left: 1px solid var(--ctl); border-top: 1px solid var(--ctl); margin: -1px 0 0 -1px; overflow-wrap: anywhere; }
ol.steps { margin: 0; padding: 12px 0 0 24px; display: grid; gap: 8px; color: var(--ink-2); }

/* callouts */
.box { border: 1px solid var(--line); border-radius: var(--r); padding: 16px; margin-bottom: 24px; display: grid; gap: 8px; }
.box.warn { border-color: var(--warn); } .box.err { border-color: var(--crit); } .box.info { border-color: var(--accent); }
.box > * { min-width: 0; }
.box p { overflow-wrap: anywhere; }
.box .box-title { display: flex; gap: 8px; align-items: center; font-weight: 700; }
.box.warn .box-title .ic { color: var(--warn); } .box.err .box-title .ic { color: var(--crit); } .box.info .box-title .ic { color: var(--accent); }
.box .acts { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
.box ul { margin: 0; padding-left: 20px; }

/* details */
details.fold { margin-top: 16px; }
details.fold + .sec { margin-top: 32px; }
details.fold > summary, details.xrow > summary { cursor: pointer; list-style: none; }
details.fold > summary::-webkit-details-marker, details.xrow > summary::-webkit-details-marker, details.menu > summary::-webkit-details-marker { display: none; }
details.fold > summary { color: var(--ink-2); font-size: 13px; min-height: 24px; display: inline-flex; align-items: center; }
details.fold > summary::before { content: "+"; color: var(--accent); width: 16px; display: inline-block; }
details.fold[open] > summary::before { content: "-"; }
details.fold > .fold-body { padding-top: 12px; }
details.xrow { border-bottom: 1px solid var(--line); }
details.xrow > summary { display: grid; grid-template-columns: minmax(0, 1fr) 160px 200px 16px; gap: 4px 16px; align-items: center; padding: 12px 8px; }
details.xrow > summary::after { content: "+"; color: var(--accent); }
details.xrow[open] > summary::after { content: "-"; }
details.xrow .xbody { padding: 8px 8px 24px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
details.xrow > summary .title { color: var(--ink); font-weight: 500; overflow-wrap: anywhere; justify-self: start; }
details.xrow > summary .who { display: grid; justify-items: start; gap: 4px; min-width: 0; }
.who-facts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 13px; }
.who-facts .sys { color: var(--muted); }
.chip { display: inline-flex; align-items: center; font-size: 12px; line-height: 18px; padding: 0 8px; border: 1px solid var(--line); border-radius: 999px; background: var(--sunk); color: var(--ink-2); overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chips-item { display: inline-flex; align-items: center; gap: 2px; }
button.chip-x { min-height: 24px; min-width: 24px; padding: 0; border-color: transparent; color: var(--muted); }
button.chip-x:hover { border-color: var(--ctl); color: var(--ink); }
form.chip-add { gap: 8px; }
form.chip-add input[type=text] { width: 160px; min-height: 28px; }
details.xrow .xbody .box { margin-bottom: 0; }
details.xrow .xbody .savebar { padding-top: 0; gap: 8px; }
dl.kv .note { display: block; font-size: 13px; }
dl.kv .kv-sub { display: block; font-size: 13px; color: var(--muted); margin-top: 2px; }
details.menu { position: relative; display: inline-block; }
details.menu > summary { list-style: none; cursor: pointer; min-width: 32px; min-height: 32px; border: 1px solid var(--ctl); border-radius: var(--r); display: inline-flex; align-items: center; justify-content: center; }
details.menu > summary:hover, details.menu[open] > summary { border-color: var(--ink); }
details.menu .pop { position: absolute; right: 0; top: calc(100% + 4px); z-index: 20; min-width: 176px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow); padding: 4px; display: grid; }
details.menu .pop form { display: grid; margin: 0; }
details.menu .pop button, details.menu .pop a { border: 0; border-radius: var(--r); display: flex; align-items: center; justify-content: flex-start; min-height: 32px; padding: 4px 12px; font-size: 13px; font-weight: 400; color: var(--ink); white-space: nowrap; }
details.menu .pop .danger { color: var(--crit); }
details.menu .pop .menu-info { padding: 4px 12px; font-size: 12px; color: var(--ink-2); white-space: nowrap; overflow-wrap: anywhere; }
details.menu .pop .menu-info .k { color: var(--muted); }
details.menu .pop .menu-info + :not(.menu-info) { margin-top: 4px; border-top: 1px solid var(--line); padding-top: 4px; }
.tab-note { font-size: 13px; color: var(--muted); margin: -4px 0 16px; }
details.menu .pop button:hover, details.menu .pop a:hover { background: var(--sunk); }
/* an input's suggestions, drawn like the menu a select opens: the input's width, a check by the current value, the active row in the accent */
.suggest { position: relative; display: grid; }
.suggest-list { position: absolute; left: 0; right: 0; top: calc(100% + 4px); z-index: 20; margin: 0; padding: 4px; list-style: none; max-height: 240px; overflow-y: auto; background: var(--panel); border: 1px solid var(--ctl); border-radius: 6px; box-shadow: var(--shadow); font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
.suggest-list[hidden] { display: none; }
.suggest-list li { display: grid; grid-template-columns: 16px minmax(0, 1fr); align-items: center; min-height: 24px; padding: 2px 8px 2px 4px; border-radius: 4px; color: var(--ink); cursor: default; overflow-wrap: anywhere; }
.suggest-list li::before { content: ""; }
.suggest-list li[aria-selected="true"]::before { justify-self: center; width: 4px; height: 8px; margin-top: -2px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
.suggest-list li[data-active] { background: var(--accent); color: var(--accent-ink); }

dl.kv { display: grid; grid-template-columns: 136px minmax(0, 1fr); gap: 8px 16px; margin: 0; }
dl.kv dt { color: var(--muted); font-size: 13px; }
dl.kv dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }

/* stage track */
/* One block for the tracker and its note keeps the gap above Details and Threads the same at every stage. */
.tracker { margin-bottom: 24px; }
ol.track { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: nowrap; font-size: 13px; color: var(--muted); }
ol.track li { display: flex; align-items: center; flex: 0 0 auto; white-space: nowrap; }
ol.track li + li { flex: 1 1 auto; min-width: 0; }
ol.track .pip { display: none; width: 8px; height: 8px; border: 1px solid var(--ctl); border-radius: 50%; }
ol.track .link { display: flex; flex: 1 1 auto; min-width: 16px; min-height: 24px; align-items: center; gap: 4px; margin: 0 8px; padding: 0; font-size: 12px; color: inherit; }
ol.track .link i { flex: 1 1 auto; min-width: 6px; height: 1px; background: var(--ctl); }
ol.track .link.loop { color: var(--warn); font-weight: 500; }
ol.track li.past .link i, ol.track li.now .link i, ol.track li.done .link i { background: var(--good); }
ol.track .lbl { display: inline-flex; align-items: center; gap: 4px; padding-bottom: 2px; border-bottom: 2px solid transparent; }
ol.track li.past .lbl { color: var(--ink-2); }
ol.track li.past .lbl .ic, ol.track li.done .lbl { color: var(--good); }
ol.track li.done .lbl { font-weight: 700; }
ol.track li.now .lbl { color: var(--ink); font-weight: 700; border-bottom-color: var(--accent); }
ol.track li.now.hold .lbl { border-bottom-color: var(--warn); }
ol.track li.now.stop .lbl { border-bottom-color: var(--crit); }
.track-m { display: none; }
.track-m b { color: var(--ink); }
.facts { display: flex; flex-wrap: wrap; gap: 4px 24px; font-size: 13px; color: var(--ink); margin: -8px 0 16px; }
.facts .k { color: var(--muted); margin-right: 6px; }
.cols-main { display: grid; grid-template-columns: minmax(0, 1fr) 320px; gap: 48px; align-items: start; }
.cols-main .sec { margin-bottom: 32px; }
details.fold.brief { margin: 0 0 32px; }
.brief-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; color: var(--ink-2); padding: 8px 8px 0; margin: 0; max-width: none; }
.sec.brief .brief-text { padding: 12px 8px; }
.brief-none { font-size: 13px; color: var(--muted); margin: 0 0 32px; padding: 0 8px; }
.findings .row .title { white-space: normal; overflow-wrap: anywhere; }
.merge-state { padding: 12px 8px; display: grid; gap: 8px; justify-items: start; font-size: 13px; }
.merge-state form.inline { margin: 0; }
dl.kv.det { grid-template-columns: 72px minmax(0, 1fr); padding: 12px 8px; }
dl.kv.det dd.br { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; overflow-wrap: normal; }
.box form.answer { display: grid; gap: 8px; flex: 1 1 100%; margin: 0; }
.box form.answer .field { margin: 0; }
.box form.answer button { justify-self: start; }

/* timeline, transcript, diff */
.hist { list-style: none; margin: 0; padding: 0; font-size: 13px; }
.hist li { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 12px; padding: 8px; border-bottom: 1px solid var(--line); }
.hist.dated li { grid-template-columns: 104px minmax(0, 1fr); }
.hist .tm { color: var(--muted); }
.hist .what { color: var(--ink); font-weight: 500; display: inline-block; min-width: 120px; margin-right: 12px; }
.hist .what.t-you { color: var(--warn); } .hist .what.t-bad { color: var(--crit); } .hist .what.t-off { color: var(--muted); }
.hist .note { color: var(--muted); overflow-wrap: anywhere; }
.term { background: var(--sunk); border: 1px solid var(--line); border-radius: var(--r); max-height: 560px; overflow: auto; }
ol.log { list-style: none; margin: 0; padding: 8px 0; font-size: 13px; }
ol.log li { display: grid; grid-template-columns: 40px 120px minmax(0, 1fr); gap: 0 12px; padding: 4px 16px; }
ol.log .n, ol.log .who { color: var(--muted); }
ol.log .agent .who { color: var(--accent); }
ol.log .what { overflow-wrap: anywhere; white-space: pre-wrap; }
ol.log .tool .what { color: var(--ink-2); }
/* Long lines wrap instead of scrolling, so a phone shows the whole change; wrapped lines hang under the text, clear of the +/- mark. */
.diff { border: 1px solid var(--line); border-radius: var(--r); font-size: 13px; margin-top: 12px; min-width: 0; }
.diff .path { background: var(--sunk); color: var(--ink-2); padding: 4px 12px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.diff .ln { white-space: pre-wrap; overflow-wrap: anywhere; padding: 0 12px 0 calc(12px + 2ch); text-indent: -2ch; }
.diff .add { background: var(--add); } .diff .del { background: var(--del); }
.diff .ctx { color: var(--muted); }
p.desc { margin: 0; max-width: 72ch; white-space: pre-wrap; overflow-wrap: anywhere; }
pre.block { background: var(--sunk); border: 1px solid var(--line); border-radius: var(--r); padding: 12px; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
textarea.config { min-height: 420px; font-size: 13px; }
textarea.config.short { min-height: 144px; }
.sub .facts { margin: 0; }
.skill-checks { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 32px; padding: 12px 8px; border: 0; border-bottom: 1px solid var(--line); margin: 0; }
.skill-checks .check { display: grid; grid-template-columns: 16px 144px minmax(0, 1fr); gap: 8px; align-items: center; }
.sec > p.para { padding: 12px 8px; margin: 0; font-size: 13px; max-width: 72ch; }
.form.wide > .sec { margin-bottom: 24px; }
.skill-checks .check strong { overflow-wrap: anywhere; }
.savebar label.message { display: flex; gap: 8px; align-items: center; flex: 1 1 280px; min-width: 0; color: var(--muted); }
.savebar label.message input { flex: 1 1 auto; min-width: 0; width: auto; }
.code-big { font-size: 24px; font-weight: 700; letter-spacing: 0.08em; padding: 8px 16px; border: 1px dashed var(--ctl); border-radius: var(--r); display: inline-block; background: var(--sunk); }

/* charts */
/* each total as wide as its label, so a sub-label stays on one line at desktop width */
.totals { display: grid; grid-template-columns: repeat(7, minmax(max-content, 1fr)); align-items: start; gap: 16px 24px; margin: 8px 0 32px; padding: 0; list-style: none; }
.totals li { display: grid; align-content: start; }
.totals b { font-size: 18px; font-weight: 700; }
.totals span { color: var(--muted); font-size: 13px; }
.totals span + span { font-size: 12px; white-space: nowrap; }
.legend { display: flex; flex-wrap: wrap; gap: 8px 24px; font-size: 13px; color: var(--ink-2); margin: 16px 0 8px; padding: 0; list-style: none; }
.legend li { display: inline-flex; gap: 8px; align-items: center; }
.key { width: 12px; height: 12px; border-radius: 2px; flex: none; display: inline-block; }
.chart { position: relative; }
/* A chart heading that follows another chart needs room below that chart's day labels. */
.chart + h3 { margin-top: 32px; }
.chart svg { display: block; width: 100%; height: auto; overflow: visible; }
/* The narrow drawing has no viewBox, so it gets its height here and its value labels the box's left padding. */
.chart svg.narrow { display: none; width: calc(100% - 32px); height: 220px; margin-left: 32px; }
.chart text { font-size: 12px; fill: var(--muted); font-family: var(--mono); }
.chart .hit rect { fill: var(--ink); fill-opacity: 0; }
.chart .hit:hover rect { fill-opacity: 0.06; }
.chart .hit .pt { opacity: 0; }
.chart .hit:hover .pt { opacity: 1; }
.builder { display: flex; flex-wrap: wrap; align-items: end; gap: 12px 16px; margin: 8px 0; }
.builder + .hint { margin-bottom: 16px; }
/* Below its own width a builder chart scrolls in its box, so its text keeps a readable size. */
.chart.plot { overflow-x: auto; }
.chart.plot svg { min-width: 600px; }
.chart-tip { position: fixed; z-index: 60; pointer-events: none; max-width: 240px; background: var(--panel); color: var(--ink); border: 1px solid var(--ctl); border-radius: var(--r); box-shadow: var(--shadow); padding: 8px 12px; font-size: 13px; display: grid; gap: 2px; }
.chart-tip[hidden] { display: none; }
.chart-tip b { font-weight: 500; }
.chart-tip div { color: var(--ink-2); font-family: var(--mono); }
.minis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px; padding-top: 16px; }
.minis h3 { color: var(--ink-2); font-weight: 500; margin-bottom: 8px; }
.minis svg { max-width: 420px; }
.minis.four { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 24px; }
@media (max-width: 1280px) { .minis.four { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { text-align: left; padding: 6px 16px 6px 0; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 400; }
td.r, th.r { text-align: right; }
.table-region { overflow-x: auto; }
.table-region th, .table-region td { white-space: nowrap; }
.table-region tbody th { color: var(--ink); }

/* activity: one row per event or per task burst, under day headings; + opens a fold */
h2.day { font-size: 12px; font-weight: 400; color: var(--muted); padding: 20px 8px 6px; border-bottom: 1px solid var(--line); }
.bar.acts-bar { justify-content: flex-start; gap: 8px; }
.acts-bar input[type="search"] { width: 200px; }
ul.acts-list { list-style: none; margin: 0; padding: 0; }
.act a { text-decoration: none; }
.act a:hover { text-decoration: underline; }
.act { position: relative; display: grid; grid-template-columns: 56px 104px minmax(0, 1fr) auto; gap: 12px; padding: 8px 8px 8px 24px; border-bottom: 1px solid var(--line); font-size: 13px; align-items: baseline; }
.act > * { min-width: 0; }
.act .tm, .act .tag, .act .trail, .act span.args { color: var(--muted); }
.act .say { overflow-wrap: anywhere; }
.act .trail b { color: var(--ink-2); font-weight: 500; }
.act a { color: var(--ink); }
.act details > summary { cursor: pointer; list-style: none; display: inline; }
.act details > summary::-webkit-details-marker { display: none; }
.act details.x > summary::before { content: "+"; color: var(--accent); position: absolute; left: 8px; }
.act details.x[open] > summary::before { content: "-"; }
.act .err { display: block; color: var(--crit); font-size: 12px; margin-top: 2px; }
.act .cnt { color: var(--muted); font-size: 12px; white-space: nowrap; }
.act .out { display: flex; gap: 8px; align-items: baseline; justify-content: flex-end; flex-wrap: wrap; }
.act .sub-ev { margin-top: 6px; display: grid; grid-template-columns: 48px minmax(0, 1fr); gap: 2px 8px; color: var(--muted); }
.acts-list.calls .act .ag { display: none; }
pre.args { margin: 6px 0 0; padding: 8px; background: var(--sunk); border-radius: var(--r); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }

/* machines: one row per machine whose readings line up in fixed columns; + before the name opens it */
.mhead, details.mrow > summary { display: grid; grid-template-columns: minmax(0, 26fr) minmax(0, 12fr) minmax(0, 11fr) minmax(0, 11fr) minmax(0, 11fr) minmax(0, 19fr) minmax(0, 10fr); gap: 4px 16px; align-items: center; }
.mhead { font-size: 13px; color: var(--muted); padding: 6px 8px; border-bottom: 1px solid var(--line); }
.mhead .r, details.mrow .r { text-align: right; justify-self: end; }
details.mrow > summary { padding: 10px 8px; }
details.mrow > summary::after, details.mrow[open] > summary::after { content: none; }
details.mrow[open] > summary { background: var(--wash); }
details.mrow .who .subline { display: block; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.mhead span { white-space: nowrap; }
details.mrow > summary .title::before { content: "+ "; color: var(--accent); }
details.mrow[open] > summary .title::before { content: "- "; }
details.mrow > summary .span3 { grid-column: span 3; font-size: 13px; }
details.mrow > summary .span2 { grid-column: span 2; }
details.mrow .signs { display: grid; justify-items: start; gap: 2px; }
details.mrow .subline.narrow, details.mrow .narrow-link { display: none; }
details.mrow .xbody { padding: 16px 8px 20px 24px; background: var(--panel); }
.meter { display: inline-grid; grid-template-columns: 48px 36px; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); }
.meter .tr, .ubar .tr { display: block; height: 6px; background: var(--sunk); border-radius: 3px; border: 1px solid var(--line); position: relative; }
.meter .fl, .ubar .fl { display: block; height: 100%; background: var(--series-1); border-radius: 3px; }
.meter.warn, .ubar.warn { color: var(--warn); }
.meter.warn .fl, .ubar.warn .fl { background: var(--warn); }
details.edit { display: inline-block; }
details.edit > summary { list-style: none; cursor: pointer; color: var(--accent); }
details.edit > summary::-webkit-details-marker { display: none; }
details.edit[open] { display: block; flex-basis: 100%; }
.macts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.mcharts { display: grid; gap: 8px; }
.mcharts .minis { padding-top: 0; }
dl.kv.two { grid-template-columns: 96px minmax(0, 1fr) 96px minmax(0, 1fr); }
p.foot { font-size: 12px; padding: 8px; max-width: none; }
#accounts { margin-top: 24px; }
/* Accounts: each window's use, with a tick where new threads stop */
.ubar { display: grid; grid-template-columns: 40px minmax(56px, 160px); gap: 8px; align-items: center; font-size: 12px; color: var(--ink-2); }
.ubar .rs { position: absolute; top: -3px; bottom: -3px; width: 2px; background: var(--ink-2); }
table.accts td { vertical-align: top; }
table.accts .title { display: block; }
table.accts .subline { display: block; font-size: 12px; color: var(--muted); margin-top: 2px; }
table.accts .subline.t-you { color: var(--warn); }

/* dialog: a popover, which the browser centres and puts above a backdrop */
.dlg { background: var(--panel); color: var(--ink); border: 1px solid var(--ctl); border-radius: 6px; padding: 0; width: min(520px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow: auto; box-shadow: var(--shadow); }
.dlg::backdrop { background: rgba(0,0,0,0.6); }
.dlg form { margin: 0; }
.dlg-head { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 16px 24px; border-bottom: 1px solid var(--line); }
.dlg-body { padding: 24px; display: grid; gap: 16px; }
.dlg .choices { grid-template-columns: minmax(0, 1fr); }
.dlg-foot { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 16px 24px; border-top: 1px solid var(--line); }
.dlg-foot .hint { flex: 1 1 100%; text-align: right; }

/* triage: a list of outside issues beside the open one */
.tri { display: grid; grid-template-columns: 480px minmax(0, 1fr); border-top: 1px solid var(--line); }
.tri-list { border-right: 1px solid var(--line); min-width: 0; }
.tri-detail { min-width: 0; display: flex; flex-direction: column; }
.tri .dpad { flex: 1 0 auto; }
.tri .lhead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-height: 48px; padding: 8px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--ink-2); }
.tri .lhead .grow { flex: 1; }
.tri .lhead .acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.tri [hidden] { display: none !important; }
.tri .cb { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
.tri .cbwrap { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; flex: none; }
.tri ul.qlist { list-style: none; margin: 0; padding: 0; }
.tri .q { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 0 8px; padding: 0 8px; border-bottom: 1px solid var(--line); }
.tri .q .cbwrap { margin-top: 12px; }
.tri .q:has(> .pick[aria-current="true"]) { background: var(--wash); box-shadow: inset 3px 0 0 var(--accent); }
.tri .q[data-depth="1"] { padding-left: 28px; }
.tri .q[data-depth="2"] { padding-left: 48px; }
.tri .q[data-depth="3"] { padding-left: 68px; }
.tri .q.deep { padding-left: 88px; }
.tri .q .pick.static { cursor: default; }
.tri .q:not(:has(> .pick[aria-current="true"])):hover { background: var(--sunk); }
.pick { display: grid; gap: 4px; padding: 12px 0; min-width: 0; color: inherit; text-decoration: none; }
.pick:focus-visible { outline-offset: -2px; }
.pick .t { color: var(--ink); font-weight: 500; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.pick .num, .dtop h2 .num { color: var(--muted); font-weight: 400; margin-right: 8px; }
.pick .tl { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.pick .tl .t { flex: 1; min-width: 0; }
.pick .age { color: var(--muted); font-size: 12px; white-space: nowrap; }
.pick .m { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
kbd { font: inherit; font-size: 12px; border: 1px solid var(--ctl); border-radius: 3px; padding: 0 4px; color: var(--ink-2); }
.tri .dpad { padding: 0 32px 32px; }
.tri .dtop { padding: 16px 0; border-bottom: 1px solid var(--line); }
.tri .dtop h2 { font-size: 18px; overflow-wrap: anywhere; }
/* An inline block keeps the link's underline off the dot before it. */
.tri .dmeta > * + *::before { content: "\\00b7"; display: inline-block; margin-right: 8px; color: var(--muted); }
.tri .dmeta { display: flex; flex-wrap: wrap; gap: 4px 8px; margin-top: 8px; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.tri-detail .back { display: none; }
.tri .blk { padding: 24px 0; display: grid; gap: 12px; }
.tri .blk h3 { color: var(--ink-2); font-weight: 500; font-size: 13px; }
.tri .blk .empty { padding: 0; }
.tri ul.picked { margin: 0; padding-left: 20px; display: grid; gap: 4px; overflow-wrap: anywhere; }
.issue-body { display: grid; gap: 12px; overflow-wrap: anywhere; color: var(--ink-2); max-width: 72ch; }
.issue-body h4, .issue-body h5, .issue-body h6 { margin: 8px 0 0; color: var(--ink); line-height: 1.4; }
.issue-body h4 { font-size: 16px; }
.issue-body h5, .issue-body h6 { font-size: 14px; }
.issue-body ul, .issue-body ol { margin: 0; padding-left: 24px; display: grid; gap: 4px; }
.issue-body li > ul, .issue-body li > ol { margin-top: 4px; }
.issue-body li > p + p, .issue-body li > p + pre { margin-top: 8px; }
.issue-body :not(pre) > code { background: var(--sunk); border-radius: 3px; padding: 0 4px; color: var(--ink); }
.issue-body blockquote { margin: 0; padding-left: 12px; border-left: 3px solid var(--line); color: var(--muted); display: grid; gap: 8px; }
.issue-body hr { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--line); }
.tri .dfail { padding: 0 32px 12px; font-size: 13px; color: var(--ink-2); }
.tri .dacts { position: sticky; bottom: 0; background: var(--bg); border-top: 1px solid var(--line); padding: 12px 32px; display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; z-index: 2; }
.tri .dbar { position: sticky; bottom: 0; background: var(--bg); z-index: 2; }
.tri .dbar .dacts { position: static; }
.tri .dacts:has(+ .keys) { padding-bottom: 4px; }
.tri .keys { margin: 0; padding: 0 32px 12px; font-size: 13px; color: var(--muted); max-width: none; }
.head .acts .tabsel { margin: 0; }
@media (max-width: 1240px) {
  /* Readings as numbers, and a link near its end moves to the subline. */
  .mhead, details.mrow > summary { grid-template-columns: minmax(0, 27fr) minmax(0, 19fr) minmax(0, 9fr) minmax(0, 9fr) minmax(0, 9fr) minmax(0, 27fr); }
  .mhead .wide-only, details.mrow .wide-only { display: none; }
  details.mrow > summary .span2 { grid-column: span 1; }
  details.mrow .narrow-link { display: inline; }
  .meter { grid-template-columns: auto; }
  .meter .tr { display: none; }
  dl.kv.two { grid-template-columns: 96px minmax(0, 1fr); }
  .totals { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .totals span + span { white-space: normal; }
  .tri { grid-template-columns: 360px minmax(0, 1fr); }
  .tri .keys { display: none; }
  .tri .dacts:has(+ .keys) { padding-bottom: 12px; }
}
@media (min-width: 1101px) {
  .page.wide:has(> .tri) { height: 100vh; height: 100dvh; padding-bottom: 0; display: flex; flex-direction: column; }
  .page.wide:has(> .tri) > * { flex: none; }
  .page.wide > .tri { flex: 1 1 auto; min-height: 0; grid-template-rows: minmax(0, 1fr); }
  .tri-list, .tri-detail { min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
  .tri .lhead { position: sticky; top: 0; z-index: 2; background: var(--bg); }
}
.tri .rejform { display: grid; gap: 12px; padding: 16px 32px; border-top: 1px solid var(--line); background: var(--panel); }
.tri .rejform textarea { width: 100%; }
.tri .rejform .row-acts { display: flex; gap: 8px 12px; flex-wrap: wrap; align-items: center; }
.sg { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; }
.sg.admit { color: var(--good); } .sg.reject { color: var(--crit); } .sg.ask { color: var(--warn); }
.sg.reading { color: var(--muted); } .sg.asked { color: var(--ink-2); } .sg.none { color: var(--crit); }
.sg.reading .ic { animation: spin 1.6s linear infinite; }
.tri .verdict .sg { font-size: 16px; font-weight: 700; }
.tri .verdict .sg .ic { width: 18px; height: 18px; }
.tri .why, .tri .work { overflow-wrap: anywhere; white-space: pre-wrap; max-width: 72ch; }
.tri .facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; font-size: 13px; margin: 0; }
.tri .facts dt { color: var(--muted); }
.tri .facts dd { margin: 0; overflow-wrap: anywhere; }
.tri .flag { display: flex; gap: 6px; align-items: center; font-size: 13px; color: var(--warn); }
.tri .prov { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center; font-size: 13px; color: var(--muted); }
.tri .draft { display: grid; gap: 8px; }
.tri .draft textarea { width: 100%; min-height: 96px; }
.tri .draft .row-acts { display: flex; gap: 8px 12px; flex-wrap: wrap; align-items: center; }
.tri .skelline { height: 12px; width: 86%; border-radius: 2px; background: var(--sunk); }
.tri .skelline.short { width: 64%; }
.tri .blk + .blk { border-top: 1px solid var(--line); }

/* login */
.login { max-width: 372px; margin: 96px auto 48px; padding: 0 16px; display: grid; gap: 24px; align-content: start; }
.login-head { display: flex; align-items: center; gap: 12px; }
.login-head img { width: 36px; height: 36px; border-radius: 6px; }
.login .form { max-width: none; }
.login .form button { width: 100%; }
.login .box { margin: 0; }

@media (max-width: 1100px) {
  .presets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .tri { grid-template-columns: minmax(0, 1fr); border-top: 0; }
  .tri-list, .tri-detail { min-width: 0; }
  .tri-list { border-right: 0; }
  .tri.open .tri-list { display: none; }
  .tri:not(.open) .tri-detail { display: none; }
  .tri-detail .back { display: inline-flex; align-self: flex-start; margin-top: 8px; }
  .tri .dpad { padding: 0 0 24px; }
  .tri .dfail { padding: 0 0 12px; }
  .tri .dacts { padding: 12px 16px; margin: 0 -16px; }
  .tri .dbar { margin: 0 -16px; padding: 0 16px; }
  .tri .dbar .dacts { margin: 0 -16px; }
  .tri .rejform { padding: 16px; margin: 0 -16px; }
  ol.track { display: none; }
  .track-m { display: block; font-size: 13px; color: var(--muted); }
  .cols-main { display: flex; flex-direction: column; gap: 0; align-items: stretch; }
  .cols-main > div { display: contents; }
  .cols-main .o1 { order: 1; } .cols-main .o2 { order: 2; } .cols-main .o3 { order: 3; } .cols-main .o4 { order: 4; } .cols-main .o5 { order: 5; }
}

@media (max-width: 860px) {
  ol.track li:not(.now):not(.done) .name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  ol.track .pip { display: block; }
  ol.track .link { margin: 0 6px; min-width: 8px; }
  ol.track .link i { min-width: 4px; }
  .shell { grid-template-columns: minmax(0, 1fr); }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 16px; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--bg); z-index: 30; }
  aside.side:not(:popover-open) { display: none; }
  aside.side:popover-open { position: fixed; inset: 0 auto 0 0; width: min(320px, 100vw); max-height: none; background: var(--bg); border-right: 1px solid var(--line); box-shadow: var(--shadow); }
  aside.side::backdrop { display: block; background: rgba(0,0,0,0.6); }
  .side-close { display: inline-flex; }
  .shell > main { border-left: 0; }
  .page { padding: 16px 16px 96px; }
  .head .scope select { max-width: 170px; }
  .login { margin-top: 48px; }
  .cols, .minis, .minis.four { grid-template-columns: minmax(0, 1fr); }
  .choices, .choices.two { grid-template-columns: minmax(0, 1fr); }
  button, .btn, .nav-group a, select, input[type=text], input[type=number], input[type=password], input[type=url], input[type=search], input[type=email], input[type=file], details.menu > summary, details.menu .pop a, details.menu .pop button, .suggest-list li { min-height: 44px; }
  .icon-btn, details.menu > summary { min-width: 44px; }
  /* Rows wrap on a phone and put the button at the left, where a popup pinned to its right edge runs off the screen, so the menu opens as a sheet across the bottom instead. */
  details.menu .pop { position: fixed; top: auto; left: 8px; right: 8px; bottom: 8px; min-width: 0; max-height: calc(100dvh - 16px); overflow-y: auto; }
  details.menu .pop a, details.menu .pop button { white-space: normal; text-align: left; }
  .link, .seg a, .tabs a { min-height: 44px; }
  .tabs a { display: inline-flex; align-items: center; }
  select, input, textarea { font-size: 16px !important; }
  /* A phone gets the drawing in screen pixels, which fits its width with the text at full size. */
  .chart svg.wide { display: none; }
  .chart svg.narrow { display: block; }
  .minis svg { max-width: 320px; }
  .tri .lhead { padding: 8px 0; }
  .tri .q { padding: 0; }
}
@media (max-width: 600px) {
  .presets { grid-template-columns: minmax(0, 1fr); }
  .hide-p, .hide-m { display: none; }
  .bar.acts-bar { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .acts-bar > .grp, .acts-bar .tabsel { display: contents; }
  .acts-bar select, .acts-bar input[type="search"] { width: 100%; }
  .acts-bar:has(select[name="role"]) input[type="search"] { grid-column: 1 / -1; }
  .totals { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 28px; }
  .act { grid-template-columns: 48px minmax(0, 1fr); }
  .act .tag { display: none; }
  .acts-list.calls .act .ag { display: inline; }
  .act > .out { grid-column: 2; justify-content: flex-start; padding-left: 16px; }
  .act > .out:empty { display: none; }
  .head.scoped:has(> .acts) { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px 12px; }
  .head.scoped:has(> .acts) > .l { display: contents; }
  .head.scoped:has(> .acts) h1 { grid-column: 1; grid-row: 1; }
  .head.scoped:has(> .acts) > .acts { grid-column: 2; grid-row: 1; }
  .head.scoped:has(> .acts) .scope { grid-column: 1 / -1; grid-row: 2; }
  .head.scoped:has(> .acts) > .sub { grid-column: 1 / -1; }
  /* a period control is too wide to share the title's line, so the project picker takes it */
  .head.scoped:has(> .acts > .seg) { grid-template-columns: auto minmax(0, 1fr); }
  .head.scoped:has(> .acts > .seg) .scope { grid-column: 2; grid-row: 1; }
  .head.scoped:has(> .acts > .seg) > .acts { grid-column: 1 / -1; grid-row: 2; }
  .show-m { display: block; }
  .show-m-i { display: inline; }
  nav.tabs:has(+ .tabsel), .seg:has(+ .tabsel) { display: none; }
  .tabsel { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 16px; font-size: 13px; }
  .tabsel select { flex: 1 1 100%; }
  .tabsel .t-you { margin-left: auto; }
  .strip { flex-wrap: wrap; align-items: flex-start; }
  .row .subline.oneline { -webkit-line-clamp: 3; }
  .sec-head { flex-wrap: wrap; row-gap: 2px; }
  .sec-head .r, .sec-head .sec-right, .sec-head > a { flex-basis: 100%; justify-content: flex-start; }
  /* Dividers sit on the left of the second column and the top of later rows, so each cell keeps its borders. */
  .row { grid-template-columns: minmax(0, 1fr); }
  .row .aside { justify-content: flex-start; }
  /* Three columns on a phone would cut model names short, so each selector takes the row's full width. */
  .row[data-provider-row] .aside { grid-template-columns: minmax(0, 1fr); }
  .row[data-provider-row] .aside .link { grid-column: 1 / -1; justify-self: start; }
  .grid-head { display: none; }
  .grid-row { grid-template-columns: minmax(0, 1fr) auto !important; }
  .grid-row .c-pr { display: none; }
  .grid-row > :first-child { grid-column: 1 / -1; }
  .grid-row .desc { grid-column: 1 / -1; }
  .grid-row .c-model::before { content: "Model: "; }
  .projects .grid-row > .c-repo { grid-column: 1; grid-row: 1; }
  .projects .grid-row > .c-acts { grid-column: 2; grid-row: 1; }
  .projects .grid-row > .c-preset { grid-column: 1; grid-row: 2; }
  .projects .grid-row > .c-active { grid-column: 2; grid-row: 2; }
  .projects .grid-row > .c-active:not(:empty)::after { content: " active"; color: var(--muted); }
  .projects .grid-row > .c-rule { grid-column: 1 / -1; grid-row: 3; }
  .box.line { flex-wrap: wrap; align-items: flex-start; }
  details.xrow > summary { grid-template-columns: minmax(0, 1fr) 16px; }
  details.xrow > summary > :nth-child(2), details.xrow > summary > :nth-child(3) { grid-column: 1; }
  button.chip-x { min-height: 44px; min-width: 44px; }
  form.chip-add input[type=text] { min-height: 44px; }
  dl.kv { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  dl.kv dd { margin-bottom: 8px; }
  .hist li { grid-template-columns: 44px minmax(0, 1fr); }
  .hist .what { min-width: 0; }
  dl.kv.det { grid-template-columns: 72px minmax(0, 1fr); gap: 8px 16px; }
  dl.kv.det dd { margin-bottom: 0; }
  dl.kv.det dd.br { white-space: normal; overflow-wrap: anywhere; }
  ol.log li { grid-template-columns: 32px minmax(0, 1fr); }
  ol.log .what { grid-column: 1 / -1; }
  .setting { grid-template-columns: minmax(0, 1fr); }
  .reserve-line { flex-basis: 100%; }
    }
/* After the phone rules for rows that open, so a machine row keeps its status beside its name. */
@media (max-width: 860px) {
  .mhead { display: none; }
  details.mrow > summary { grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
  details.mrow > summary > .cell, details.mrow > summary > .span3, details.mrow > summary > .span2 { display: none; }
  details.mrow > summary > .state { grid-column: 2; grid-row: 1; }
  details.mrow .subline.narrow { display: block; }
  details.mrow .narrow-link { display: none; }
  details.mrow > summary .who { gap: 0; }
  details.mrow .xbody { padding: 12px 8px 16px 16px; }
  table.accts, table.accts tbody, table.accts tr, table.accts td { display: block; }
  table.accts thead { display: none; }
  table.accts tr { padding: 8px 0; border-bottom: 1px solid var(--line); }
  table.accts td { border: 0; padding: 2px 0; }
  table.accts td.muted { display: none; }
  table.accts td[data-l] { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 0 8px; align-items: center; }
  table.accts td[data-l]::before { content: attr(data-l); color: var(--muted); font-size: 12px; }
  table.accts td[data-l] .subline { grid-column: 2; }
  .grid2 { grid-template-columns: minmax(0, 1fr); }
  table.form-t, table.form-t tbody, table.form-t tr, table.form-t td { display: block; width: auto; }
  table.form-t thead, table.form-t colgroup { display: none; }
  table.form-t tr { padding: 8px 0; border-bottom: 1px solid var(--line); }
  table.form-t td { border: 0; padding: 4px 8px; text-align: left; }
  table.form-t td:empty { display: none; }
  table.form-t td[data-l] { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 0 8px; align-items: center; }
  table.form-t td[data-l]::before { content: attr(data-l); color: var(--muted); font-size: 12px; }
  .research .choices label { grid-template-columns: 16px minmax(0, 1fr); }
  .research .choices label .hint { grid-column: 2; }
  .savebar.sticky { bottom: 8px; }
  .skill-checks { grid-template-columns: minmax(0, 1fr); }
  .skill-checks .check { grid-template-columns: 16px minmax(0, 1fr); }
  .skill-checks .check .muted { grid-column: 2; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }

`;
