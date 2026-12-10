# Performance

## Goal

The dashboard answers at once and is usable as soon as it shows, on a factory with a month of history, so the owner never waits on a page to act on a task. The factory spends coding threads only on work that needs them.

Each section below gives numeric targets, the baselines measured against them, and the command that measures them again.

## Dashboard speed

The dashboard is server-rendered HTML. Each page loads one stylesheet, `/assets/app.css`, and a few small deferred scripts from `/assets`, with no bundler and no client framework. So the dashboard's "bundle" is the scripts and CSS one page loads. The server serves the scripts and the stylesheet minified, by `minifyScript` and `minifyStyle` in `src/web/minify.ts`, and gzips every page, script, and stylesheet of a kilobyte or more to a browser that takes gzip. The measurement counts each file both as its bytes before compression and gzipped, as the browser receives it.

### Targets

Under the throttling profile below, on the seeded data set:

| Measure                                | Target        |
| -------------------------------------- | ------------- |
| Server time, full HTML answer (median) | 50 ms or less |
| Load time (load event end)             | 500 ms        |
| Time to interactive                    | 600 ms        |
| Script per page, as served             | 20 KB         |
| CSS per page, as served                | 50 KB         |

### Measuring

```sh
npm run perf:dashboard
PERF_CHROME=/path/to/chrome npm run perf:dashboard
```

`npm run perf:dashboard` runs `test/perf/dashboard.perf.ts` through its own vitest config, `test/perf/vitest.config.ts`. It starts the test dashboard in `test/web/dashboard.ts`, set up as a working factory, on the seeded data set, and prints one row per page:

- HTML, Script, and CSS: the bytes of the page's HTML and of the same-origin scripts and stylesheets it loads, before compression and gzipped.
- Server: the median time, over five fetches after one warm-up, from the request to the last byte of the HTML.
- DCL, Load, and TTI: browser timings, only when `PERF_CHROME` names a Chrome or Chromium binary. Each is the median of five loads of the page in milliseconds from navigation start. Every load runs in the same headless tab, with the cache disabled and the tab's sessionStorage cleared after each load, so no load reuses a file or a kept lazy section from the one before.

The browser run talks to Chrome over the DevTools Protocol, so it needs no browser package. It takes about two minutes. The run fails when a page passes the byte budget below.

`test/perf/browser.test.ts` checks the time to interactive rule on given readings in every `npm test`. With `PERF_CHROME` set, it also runs the browser measurement on a page that blocks its main thread after load and checks that time to interactive ends after that long task; without it, `npm test` skips that part.

Definitions:

- Load time is the navigation's `loadEventEnd`.
- Time to interactive is the later of `domContentLoadedEventEnd`, by which every deferred script has run, and the end of the last long task, a main-thread task over 50 ms, seen up to two seconds after the load event.

Throttling: Chrome's network emulation at 40 ms round trip and 10 Mbps down and up, the desktop profile Lighthouse uses, with the CPU slowed 4 times.

Data set, built by `seedFactory` in `test/perf/seed.ts`, all on one project:

- 240 finished tasks over 30 days, 8 a day, each with an implement thread. Every tenth is abandoned; the rest merged and done, each with a review thread.
- 4 tasks implementing with a running implement thread of 40 items, 4 reviewing with a running review thread, 2 escalated to the owner, and 2 queued.
- 25 issues from outside the factory waiting in Triage.

### Byte budget

`npm test` runs `test/perf/budget.test.ts`, which builds the same seeded dashboard and fails when any measured page loads more than 15 KB of script or 54 KB of CSS before compression, or when a page, script, or stylesheet of a kilobyte or more comes back without gzip. `BUDGET` in `test/perf/measure.ts` holds the two limits. Both sit just over today's largest page, so the minified files cannot grow back; the CSS limit is above the 50 KB target, so lower it as the stylesheet shrinks.

### Baselines

Measured with `PERF_CHROME` set to Chrome for Testing 159, headless, on an 8-core 2.4 GHz x86 Linux machine. Timings are the median of three runs of the command, each itself a median of five loads; between runs a timing moved by up to 30 percent. The first table is the dashboard before minifying, gzip, and the times script's deferred Intl reads; the second is the dashboard now.

Before:

| Page                       | HTML (gzip)   | Script (gzip) | CSS (gzip)     | Server | DCL    | Load   | TTI     |
| -------------------------- | ------------- | ------------- | -------------- | ------ | ------ | ------ | ------- |
| Home, `/`                  | 12.7 KB (2.4) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 25 ms  | 596 ms | 608 ms | 596 ms  |
| Work, `/work`              | 12.1 KB (2.2) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 14 ms  | 459 ms | 468 ms | 459 ms  |
| Work, finished tab         | 29.2 KB (3.1) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 23 ms  | 585 ms | 594 ms | 585 ms  |
| Task with a running thread | 8.9 KB (2.3)  | 8.9 KB (3.6)  | 64.8 KB (13.7) | 9 ms   | 560 ms | 562 ms | 560 ms  |
| Analytics, `/analytics`    | 88.9 KB (8.0) | 7.2 KB (2.9)  | 64.8 KB (13.7) | 34 ms  | 542 ms | 555 ms | 1590 ms |
| Triage, `/triage`          | 27.9 KB (3.3) | 17.4 KB (6.2) | 64.8 KB (13.7) | 20 ms  | 673 ms | 698 ms | 673 ms  |

Now:

| Page                       | HTML (gzip)   | Script (gzip) | CSS (gzip)     | Server | DCL    | Load   | TTI    |
| -------------------------- | ------------- | ------------- | -------------- | ------ | ------ | ------ | ------ |
| Home, `/`                  | 12.7 KB (2.4) | 7.6 KB (3.2)  | 52.5 KB (11.2) | 27 ms  | 278 ms | 298 ms | 399 ms |
| Work, `/work`              | 12.1 KB (2.2) | 7.6 KB (3.2)  | 52.5 KB (11.2) | 14 ms  | 255 ms | 275 ms | 378 ms |
| Work, finished tab         | 29.2 KB (3.1) | 7.6 KB (3.2)  | 52.5 KB (11.2) | 14 ms  | 289 ms | 317 ms | 419 ms |
| Task with a running thread | 8.9 KB (2.3)  | 7.6 KB (3.2)  | 52.5 KB (11.2) | 6 ms   | 254 ms | 266 ms | 361 ms |
| Analytics, `/analytics`    | 86.8 KB (7.9) | 6.7 KB (2.8)  | 52.5 KB (11.2) | 23 ms  | 317 ms | 359 ms | 456 ms |
| Triage, `/triage`          | 27.9 KB (3.3) | 14.3 KB (5.3) | 52.5 KB (11.2) | 20 ms  | 309 ms | 340 ms | 451 ms |

Every page meets the server, script, load, and time to interactive targets. Every page still misses the CSS target, since all of them load the one 52.5 KB stylesheet.

What moved the numbers:

- The server gzips each page and file, so a page's HTML and the stylesheet reach the browser at a fifth or less of their size. The throttled network sends far fewer bytes before load.
- The scripts lose their indentation, blank lines, and comment lines, and the stylesheet its comments and spare spaces: Triage's script drops from 17.4 KB to 14.3 KB, and the stylesheet from 64.8 KB to 52.5 KB.
- The first Intl call on a page costs about 85 ms of main thread under the 4 times CPU slowdown. The times script made it while the page loaded, to store the browser's zone, and once per time for the title. It now reads the zone when the browser is next idle, after the page has rendered, and writes a time's full title when the pointer or focus first reaches it. The idle read is the long task that puts each page's time to interactive about 100 ms after its DOMContentLoaded.
- Chart coordinates drop a trailing ".0", which takes 2 KB off Analytics' HTML.

### Slowest pages

1. Analytics: time to interactive 456 ms, but one run in three reads about 1400 ms. A trace of that run's late task names Chrome's own page content extraction (`AIPageContentAgent::ContentBuilder::Build`), which walks the whole page about a second after load, and the style and layout it forces. It runs 45 to 60 ms on Analytics, around the 50 ms line for a long task. Its cost grows with the page's elements, and Analytics, at 86.8 KB of HTML, has the most. Drawing the chart sections only near the screen with `content-visibility` made that task longer, since the walk renders them anyway.
2. Triage: time to interactive 451 ms and load 340 ms. It loads the most script, 14.3 KB.
3. Work, finished tab: time to interactive 419 ms and load 317 ms.

## Thread usage

Targets and baselines for thread usage are not set yet.
