# Performance

## Goal

The dashboard answers at once and is usable as soon as it shows, on a factory with a month of history, so the owner never waits on a page to act on a task. The factory spends coding threads only on work that needs them.

Each section below gives numeric targets, the baselines measured against them, and the command that measures them again.

## Dashboard speed

The dashboard is server-rendered HTML. Each page loads one stylesheet, `/assets/app.css`, and a few small deferred scripts from `/assets`, with no bundler and no client framework. So the dashboard's "bundle" is the scripts and CSS one page loads, counted as served, since the server does not compress them, and gzipped, as a compressing proxy would send them.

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

- HTML, Script, and CSS: the bytes of the page's HTML and of the same-origin scripts and stylesheets it loads, as served and gzipped.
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

`npm test` runs `test/perf/budget.test.ts`, which builds the same seeded dashboard and fails when any measured page loads more than 20 KB of script or 72 KB of CSS, as served. `BUDGET` in `test/perf/measure.ts` holds the two limits. The CSS limit sits above the 50 KB target, just over today's stylesheet, so the stylesheet cannot grow while it is brought down to the target; lower it as the stylesheet shrinks.

### Baselines

Measured with `PERF_CHROME` set to Chrome for Testing 159, headless, on an 8-core 2.4 GHz x86 Linux machine. Timings are the median of three runs of the command, each itself a median of five loads; between runs a timing moved by up to 30 percent.

| Page                       | HTML (gzip)   | Script (gzip) | CSS (gzip)     | Server | DCL    | Load   | TTI     |
| -------------------------- | ------------- | ------------- | -------------- | ------ | ------ | ------ | ------- |
| Home, `/`                  | 12.7 KB (2.4) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 25 ms  | 596 ms | 608 ms | 596 ms  |
| Work, `/work`              | 12.1 KB (2.2) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 14 ms  | 459 ms | 468 ms | 459 ms  |
| Work, finished tab         | 29.2 KB (3.1) | 8.9 KB (3.6)  | 64.8 KB (13.7) | 23 ms  | 585 ms | 594 ms | 585 ms  |
| Task with a running thread | 8.9 KB (2.3)  | 8.9 KB (3.6)  | 64.8 KB (13.7) | 9 ms   | 560 ms | 562 ms | 560 ms  |
| Analytics, `/analytics`    | 88.9 KB (8.0) | 7.2 KB (2.9)  | 64.8 KB (13.7) | 34 ms  | 542 ms | 555 ms | 1590 ms |
| Triage, `/triage`          | 27.9 KB (3.3) | 17.4 KB (6.2) | 64.8 KB (13.7) | 20 ms  | 673 ms | 698 ms | 673 ms  |

Every page meets the server and script targets. Every page misses the CSS target, since all of them load the one 64.8 KB stylesheet, and every page but Work misses the load target.

### Slowest pages

1. Analytics: time to interactive 1590 ms, 990 ms over the target, from a long main-thread task that ends about a second after the load event. Its HTML, 88.9 KB, is the largest of any page, three times the next, and its server time, 34 ms, the longest.
2. Triage: load 698 ms and time to interactive 673 ms, the slowest load of any page. It loads the most script, 17.4 KB, near the 20 KB target.
3. Home: load 608 ms and time to interactive 596 ms, with 25 ms of server time, the second longest.

The 64.8 KB stylesheet every page loads is the largest single file on each page but Analytics, so it weighs on all three.

## Thread usage

Targets and baselines for thread usage are not set yet.
