# Install and uninstall

```sh
npm ci
npm run build
node dist/cli.js install --port 7700 --skill ~/skills/review
```

`install` asks for the dashboard password, or reads it from the first line of stdin when stdin is not a terminal. The password must be 12 to 256 characters. Install then does these steps:

1. It records hashes of the owner's personal Hermes profiles, Claude and Codex config, and T3 settings in `~/.hephaestus/baseline.json`. `src/baseline.ts` lists the files it covers. It honours `HERMES_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `T3CODE_HOME`, and records the folders it used so uninstall checks the same ones. It follows symlinks, so a linked skill's contents count too. It leaves out the files Hermes rewrites in a skills folder: the usage counts and skill locks in `.usage.json` and its lock file, `.curator_state`, `.curator_ledger.jsonl`, `.curator_backups`, `.hub`, `.bundled_manifest`, and `.locks`. It ignores them in a baseline taken before they were left out too, so a changed Hermes skill lock is not reported. The rule applies directly under every covered folder named `skills`, including Claude and Codex ones.
2. It creates `~/.hephaestus/` with mode 700 and stores the password as a scrypt hash.
3. It creates config version 1 from the starter skills Hephaestus ships and each `--skill` folder (a folder with a `SKILL.md`), and approves it. The roles' and coding threads' own instructions are not copied: they ship with Hephaestus (see [Configuration](configuration.md)), so the owner's instructions start empty.
4. It installs and starts `hephaestus.service` in `~/.config/systemd/user/` (or under `XDG_CONFIG_HOME`), and records the unit's path. It refuses to replace a unit file that is already there.
5. It waits until its own dashboard answers on the port. If any step fails, it removes the service and `~/.hephaestus/` again.

The dashboard listens on all interfaces on the chosen port, so other devices on the LAN can reach it. It uses plain HTTP, so the password and session cookie cross the LAN unencrypted. Sessions last 7 days. A client that sends 10 wrong passwords in 15 minutes is locked out for the rest of that window. The dashboard refuses any POST whose `Origin` is not the dashboard itself, so a page served from another port on the same host cannot act with the owner's session.

Once the service runs, finish setup on the dashboard as the README describes. A worker needs only one provider signed in, Claude or Codex: with one, Implement and Review both run on it, and no change in Config > Models is needed (see [Workers](workers.md)).

## Update

```sh
node dist/cli.js update
```

`update` acts on the checkout the service runs from, which it reads from the service's unit, wherever the command itself is run from. It updates to the update branch on `origin`, which is `main` unless the owner saves another on the Update page. The setting is kept in the state database, so it outlives a restart, and the dashboard and the command use the same one. `update` fetches the branch from `origin`, then fast-forwards the checkout to it when the checkout is on that branch, or switches the checkout to it when the checkout is on another branch. It then runs `npm ci` and `npm run build`, and restarts the service. When npm is older than 11, it runs npm 11 through it. When a change touched what `hermes sync` installs (`templates/hermes/`, `src/hermes/`, or `src/config/shipped.ts`) and a factory Hermes root is set up, it runs the new build's `hermes sync` before the restart. The service brings new shipped role instructions and starter skills itself when it starts (see [Configuration](configuration.md)).

It refuses, and changes nothing, when the update branch is not a valid branch name, `origin` has no branch by that name, the checkout has uncommitted changes to tracked files, is not on a branch, or cannot fetch from `origin`. On the update branch, it refuses when the checkout has commits the branch on `origin` does not. To switch branches, it refuses when the checkout has commits that no branch on `origin` has, or when a local branch of the update branch's name has commits the one on `origin` does not. When `npm ci` or the build fails, it does not restart the service: it puts the checkout back on the branch and commit it was on and rebuilds that, so the service keeps its build and a restart or reboot still starts it, and the next `update` tries again. When the new build does not start, it rolls back the same way and restarts the service on the old build. The update never runs inside the service, because a bad build would then stop the update that rolls it back. A lock file, `~/.hephaestus/update.lock`, lets one update run at a time, from the dashboard or a shell; the lock of an update whose process is gone is taken over.

The sidebar shows the commit the service runs. When the service can update itself, that version label links to the Update page, so the page is reachable whether or not an update is available. Every five minutes the service fetches the update branch from `origin`. When the branch has commits the running one lacks, the sidebar says how many, linked to the Update page (`/update`), and Home's System section says so with an Update now button and a link to the Update page. While an update holds the lock, from the dashboard or a shell, the sidebar says updating instead. A fetch that fails shows nothing. Update now runs the same `update` as a transient systemd user unit, `hephaestus-update.service`, so it outlives the restart of the service that started it; a second update is refused while one runs. The page has an Update now button in its header while no update runs. When the last fetch found the checkout on the update branch with nothing newer, or at the branch's tip, the header says Up to date with the running commit and the button is disabled. When the fetch failed, the page does not claim either way and the button stays enabled. The line under the title gives the commit the service runs, the update branch on `origin`, such as `origin/main`, with how many new commits it has, and that updating restarts the service. Under it, the page lists the newest 20 of those commits by title, with each one's short hash and commit date, and says how many older ones there are; after each fetch, the service reads them from the fetched branch with `git log`, and a failed read leaves only the count. Then the page gives the command to run on the host if the dashboard does not come back, or if the last update stopped before it finished. When `origin` has no branch by the saved name, the page says so.

The Branch section holds the update branch. Its Save branch button stays off while the name is unchanged or blank. Saving trims the name, refuses one that is not a valid branch name or that starts with `-`, and asks `origin` whether it has the branch: when it does not, the page says so and keeps the old branch. Once saved, the service checks the new branch at once, so the page shows whether it has an update. Below that the page shows the last run's output, which goes to `~/.hephaestus/update.log`, with whether the run is running, finished, failed, or stopped, and reloads every few seconds while it runs.

## Uninstall

```sh
node dist/cli.js uninstall
```

`uninstall` removes the factory setup from each worker (see [Workers](workers.md)), stops and removes the service and the factory Hermes gateway, lists every baseline file that changed since install, and deletes `~/.hephaestus/`. It exits with code 0 when nothing changed, 2 when a file changed, and 3 when the baseline was unreadable, so changes are unknown. If the service will not stop, uninstall keeps `~/.hephaestus/` and exits with an error.
