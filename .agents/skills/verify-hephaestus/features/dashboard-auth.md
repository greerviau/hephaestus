# Dashboard login and sessions

## Sub-features

- Every page except `/login` redirects to `/login` (303) without a session.
- Every `/api/` route answers 401 `{"error":"unauthorized"}` without a session.
- `POST /login` with the right password sets a Secure, HttpOnly, SameSite=Strict `hephaestus_session` cookie; a wrong one answers 401.
- `POST /logout` ends the session.
- The dashboard serves HTTPS only, with a certificate from the local CA in `~/.hephaestus/tls/`. A plain HTTP connection to the port gets no answer.
- `GET /ca.crt` serves the CA certificate without a session.
- Sessions survive a service restart.

## How to reach it

Open `https://<host>:<port>/` in a browser on the LAN that trusts the CA, as docs/install.md describes. Inside the container, curl trusts it with `--cacert .hephaestus/tls/ca.pem`, since `as-owner.sh` runs in the owner's home folder.

## Driving it

```sh
base=https://127.0.0.1:7700
test/container/as-owner.sh "$name" curl -s --cacert .hephaestus/tls/ca.pem -o /dev/null -w '%{http_code}\n' $base/
cookie=$(test/container/as-owner.sh "$name" curl -s --cacert .hephaestus/tls/ca.pem -D - -o /dev/null --data-urlencode 'password=correct horse battery' $base/login \
  | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\);.*/\1/p')
test/container/as-owner.sh "$name" curl -s --cacert .hephaestus/tls/ca.pem -H "cookie: $cookie" $base/api/session
```

## Gotchas

- Install the service first; see install.md.
