# Install and uninstall

```sh
npm ci
npm run build
node dist/cli.js install --port 7700 --skill ~/skills/review
```

`install` asks for the dashboard password, or reads it from the first line of stdin when stdin is not a terminal. The password must be 12 to 256 characters. Install then does these steps:

1. It records hashes of the owner's personal Hermes profiles, Claude and Codex config, and T3 settings in `~/.hephaestus/baseline.json`. `src/baseline.ts` lists the files it covers. It honours `HERMES_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `T3CODE_HOME`, and records the folders it used so uninstall checks the same ones. It follows symlinks, so a linked skill's contents count too. It leaves out the files Hermes rewrites in a skills folder: the usage counts and skill locks in `.usage.json` and its lock file, `.curator_state`, `.curator_ledger.jsonl`, `.curator_backups`, `.hub`, `.bundled_manifest`, and `.locks`. It ignores them in a baseline taken before they were left out too, so a changed Hermes skill lock is not reported. The rule applies directly under every covered folder named `skills`, including Claude and Codex ones.
2. It creates `~/.hephaestus/` with mode 700 and stores the password as a scrypt hash.
3. It creates the dashboard's local CA and an HTTPS certificate the CA signed, in `~/.hephaestus/tls/` (see [HTTPS and the local CA](#https-and-the-local-ca)).
4. It creates config version 1 from the starter skills Hephaestus ships and each `--skill` folder (a folder with a `SKILL.md`), and approves it. The roles' and coding threads' own instructions are not copied: they ship with Hephaestus (see [Configuration](configuration.md)), so the owner's instructions start empty.
5. It installs and starts `hephaestus.service` in `~/.config/systemd/user/` (or under `XDG_CONFIG_HOME`), and records the unit's path. It refuses to replace a unit file that is already there.
6. It waits until its own dashboard answers on the port over HTTPS with a certificate from its CA. If any step fails, it removes the service and `~/.hephaestus/` again.

When it finishes, install prints the CA certificate's path and its SHA-256 fingerprint.

The dashboard listens on all interfaces on the chosen port, so other devices on the LAN can reach it. It serves HTTPS only: a plain HTTP connection to the port gets no page, no redirect, and no login form, so the password and session cookie never cross the LAN unencrypted. The session cookie carries `Secure`, `HttpOnly`, and `SameSite=Strict`. Sessions last 7 days. A client that sends 10 wrong passwords in 15 minutes is locked out for the rest of that window. The dashboard refuses any POST whose `Origin` is not the dashboard itself, so a page served from another port on the same host cannot act with the owner's session.

Once the service runs, finish setup on the dashboard as the README describes. A worker needs only one provider signed in, Claude or Codex: with one, Implement and Review both run on it, and no change in Config > Models is needed (see [Workers](workers.md)).

## HTTPS and the local CA

Install makes a certificate authority of its own, with no outside service and no tool besides Node, and the dashboard's certificate comes from it. `~/.hephaestus/tls/` (mode 700) holds:

| File             | What it is                                                                   |
| ---------------- | ---------------------------------------------------------------------------- |
| `ca.pem`         | The local CA's certificate, valid for 10 years. Each device imports it once. |
| `ca-key.pem`     | The CA's private key, mode 600. It never leaves the host.                    |
| `server.pem`     | The dashboard's certificate, valid for 397 days, signed by the CA.           |
| `server-key.pem` | The dashboard certificate's private key, mode 600.                           |

The dashboard's certificate names `localhost`, `127.0.0.1`, `::1`, the host's name, the host's name with `.local`, and each LAN address the host has, IPv4 and IPv6, besides link-local IPv6 ones. When the service starts, and every 6 hours while it runs, it checks the certificate and issues a new one from the same CA when the host has an address the certificate does not name, when it expires within 30 days, or when its files are missing or do not match. A running service loads the new certificate without a restart, so new connections get it at once. It keeps the CA, so a device that trusts it needs nothing new. When the CA's own files are missing, the service makes a new CA, and each device must trust it again. Anyone who can read `ca-key.pem` can make certificates every device that trusts the CA accepts, so keep `~/.hephaestus/` private.

### Trust the CA on each device

Do this once per device. Get the CA certificate from `~/.hephaestus/tls/ca.pem` on the host, or open `https://<host>:7700/ca.crt` on the device and accept the one-time warning to download it. Before trusting it, compare its SHA-256 fingerprint with the one install printed, or with the output of `openssl x509 -noout -fingerprint -sha256 -in ~/.hephaestus/tls/ca.pem` on the host. A file whose fingerprint differs did not come from this install: do not trust it.

- **macOS**: open the file in Keychain Access, add it to the System or login keychain, open the certificate, and under Trust set "When using this certificate" to Always Trust. Or run `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.pem`.
- **Windows**: run `certutil -addstore -f Root ca.pem` in an administrator terminal, or open the file, choose Install Certificate, Local Machine, and place it in Trusted Root Certification Authorities.
- **iOS and iPadOS**: open `https://<host>:7700/ca.crt` in Safari and allow the profile download. In Settings, open Profile Downloaded and install it. Then turn it on in Settings > General > About > Certificate Trust Settings.
- **Android**: download the file, then open Settings > Security > Encryption & credentials > Install a certificate > CA certificate, and pick it. The menu names vary by maker. Chrome and other apps that use the system store then trust the dashboard.
- **Linux**: on Debian and Ubuntu, copy the file to `/usr/local/share/ca-certificates/hephaestus-ca.crt` and run `sudo update-ca-certificates`. On Fedora, copy it to `/etc/pki/ca-trust/source/anchors/` and run `sudo update-ca-trust`. On Arch, copy it to `/etc/ca-certificates/trust-source/anchors/` and run `sudo update-ca-trust extract`. Chrome on Linux reads its own store: import the file under Settings > Privacy and security > Security > Manage certificates > Authorities.
- **Firefox** on any system keeps its own store: import the file under Settings > Privacy & Security > Certificates > View Certificates > Authorities, and tick "Trust this CA to identify websites".

Then open the dashboard at `https://<host>:7700`, using the host's name, its name with `.local`, or a LAN address. It opens with no certificate warning.

## Update

```sh
node dist/cli.js update
```

`update` acts on the checkout the service runs from, which it reads from the service's unit, wherever the command itself is run from. It updates to the update branch on `origin`, which is `main` unless the owner saves another on the Update page. The setting is kept in the state database, so it outlives a restart, and the dashboard and the command use the same one. `update` fetches the branch from `origin`, then fast-forwards the checkout to it when the checkout is on that branch, or switches the checkout to it when the checkout is on another branch. It then runs `npm ci` and `npm run build`, and restarts the service. When npm is older than 11, it runs npm 11 through it. When a change touched what `hermes sync` installs (`templates/hermes/`, `src/hermes/`, or `src/config/shipped.ts`) and a factory Hermes root is set up, it runs the new build's `hermes sync` before the restart. The service brings new shipped role instructions and starter skills itself when it starts (see [Configuration](configuration.md)).

It refuses, and changes nothing, when the update branch is not a valid branch name, `origin` has no branch by that name, the checkout has uncommitted changes to tracked files, is not on a branch, or cannot fetch from `origin`. On the update branch, it refuses when the checkout has commits the branch on `origin` does not. To switch branches, it refuses when the checkout has commits that no branch on `origin` has, or when a local branch of the update branch's name has commits the one on `origin` does not. When `npm ci` or the build fails, it does not restart the service: it puts the checkout back on the branch and commit it was on and rebuilds that, so the service keeps its build and a restart or reboot still starts it, and the next `update` tries again. When the new build does not start, it rolls back the same way and restarts the service on the old build. The update never runs inside the service, because a bad build would then stop the update that rolls it back. A lock file, `~/.hephaestus/update.lock`, lets one update run at a time, from the dashboard or a shell; the lock of an update whose process is gone is taken over.

The sidebar shows the commit the service runs. When the service can update itself, that version label links to the Update page, so the page is reachable whether or not an update is available. Every five minutes the service fetches the update branch from `origin`. When the branch has commits the running one lacks, the sidebar says how many, linked to the Update page (`/update`), and Home's System section says so with an Update now button and a link to the Update page. While an update holds the lock, from the dashboard or a shell, the sidebar says updating instead. A fetch that fails shows nothing. Update now runs the same `update` as a transient systemd user unit, `hephaestus-update.service`, so it outlives the restart of the service that started it; a second update is refused while one runs. The page has Check for updates and Update now buttons in its header while no update runs. When the last fetch found the checkout on the update branch with nothing newer, or at the branch's tip, the header says Up to date with the running commit and Update now is disabled. When the scheduled fetch failed, the page does not claim either way and Update now stays enabled. Check for updates runs the same fetch and comparison at once, for the saved update branch: it fetches the branch from `origin` and reads git, and pulls, builds, and restarts nothing. One check runs at a time: a check asked for while another runs, scheduled or not, or while an update runs, is refused, and a scheduled check, or the one that follows saving a branch, waits for the check before it to end. When the check fails, such as when `origin` cannot be reached or has no branch by the saved name, the page shows git's error and keeps what the last check that worked found. The line under the title gives the commit the service runs, the update branch on `origin`, such as `origin/main`, with how many new commits it has and the newest one's short hash, the time of the last check that worked, which a failed scheduled check clears, and that updating restarts the service. Under it, the page lists the newest 20 of those commits by title, with each one's short hash and commit date, and says how many older ones there are; after each fetch, the service reads them from the fetched branch with `git log`, and a failed read leaves only the count. Then the page gives the command to run on the host if the dashboard does not come back, or if the last update stopped before it finished. When `origin` has no branch by the saved name, the page says so.

The Branch section holds the update branch. Its Save branch button stays off while the name is unchanged or blank. Saving trims the name, refuses one that is not a valid branch name or that starts with `-`, and asks `origin` whether it has the branch: when it does not, the page says so and keeps the old branch. Once saved, the service checks the new branch at once, so the page shows whether it has an update. Below that the page shows the last run's output, which goes to `~/.hephaestus/update.log`, with whether the run is running, finished, failed, or stopped, and reloads every few seconds while it runs.

### From a build that serves plain HTTP

A build whose dashboard serves plain HTTP checks the restarted service over plain HTTP, which a build that serves HTTPS never answers. So its `update`, and its Update now button, treat the restart as failed and roll back. To move such an install to a build that serves HTTPS, run these once on the Hephaestus host, in the checkout the service runs from:

```sh
git pull --ff-only origin main
npm ci
npm run build
systemctl --user restart hephaestus.service
```

Use the update branch in place of `main` when the owner saved another, and run `npx -y npm@11.6.2 ci` in place of `npm ci` when npm is older than 11. The service makes the local CA when it starts. Trust it on each device, as [Trust the CA on each device](#trust-the-ca-on-each-device) describes, then open the dashboard at `https://<host>:7700`. From then on, `update` and Update now work as above.

## Uninstall

```sh
node dist/cli.js uninstall
```

`uninstall` removes the factory setup from each worker (see [Workers](workers.md)), stops and removes the service and the factory Hermes gateway, lists every baseline file that changed since install, and deletes `~/.hephaestus/`, with the CA and certificate keys in it. A device that trusted the CA keeps it until its owner removes it. It exits with code 0 when nothing changed, 2 when a file changed, and 3 when the baseline was unreadable, so changes are unknown. If the service will not stop, uninstall keeps `~/.hephaestus/` and exits with an error.
