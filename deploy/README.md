# NamBox hosting runbook (F2 — Cloudflare Tunnel, Access, and Oracle Vault)

This runbook sets up NamBox on the owner's Oracle Cloud **Arm64** server behind a **Cloudflare Tunnel** and **Cloudflare Access**, with the secrets master key read from **Oracle Cloud Vault** at start-up.

> **Security rule:** Never put real passwords, tunnel tokens, `NAMBOX_SECRET_KEYS`, or real emails in git. `.env` stays untracked on the server; `NAMBOX_SECRET_KEYS` is fetched from Oracle Vault into memory at start-up and is never written to `.env`.

---

## 1. Prerequisites on the Oracle Arm64 server

- Docker Engine + Docker Compose plugin (`docker compose version`)
- Oracle Cloud CLI (`oci`) configured with **Instance Principal** (`oci --auth instance_principal iam region list`)
- A Cloudflare account managing your domain (e.g. `example.com`)

Verify your architecture is Arm64 (`aarch64` / `arm64`):

```bash
uname -m
```

---

## 2. Build the `linux/arm64` images

From the repository root on the server (or pull prebuilt `linux/arm64` images from your registry) — using direct `docker build` so image builds do not require `.env` or Vault secrets yet:

```bash
docker build -f deploy/Dockerfile -t nambox-server:local .
docker build -f presidio/Dockerfile -t nambox-presidio:local presidio
# Optional (only if enabling W2-D4 opt-in `--profile pdf-unlock`):
docker build -f pdf-unlock/Dockerfile -t nambox-pdf-unlock:local pdf-unlock
```

Both `deploy/Dockerfile` (`nambox-server`) and `presidio/Dockerfile` (`nambox-presidio`) are tested on `linux/arm64` in CI (`.github/workflows/checks.yml`). `pdf-unlock/Dockerfile` pins `PyMuPDF==1.28.2` (prebuilt Arm64 wheel) and is built/started only when opting into `--profile pdf-unlock`.

---

## 3. Oracle Cloud Vault (encryption master key)

1. In Oracle Cloud Console, create a **dedicated compartment** (containing only the NamBox secret so IAM cannot read unrelated secrets), a **Vault**, and a **Master Encryption Key** (AES-256).
2. Generate a random 32-byte key locally or on the server (never commit it):
   ```bash
   echo "1:$(openssl rand -base64 32)"
   ```
3. Store that `1:<base64>` string as a **Secret** in Oracle Vault, and copy its **Secret OCID** (`ocid1.vaultsecret...`).
4. Create an IAM **Dynamic Group** matching your Arm64 compute instance, and add a policy scoped to that dedicated NamBox compartment:
   ```text
   Allow dynamic-group <your-dynamic-group> to read secret-family in compartment <nambox-secrets-compartment>
   ```
5. Verify Instance Principal access from the server (prints nothing sensitive when piped to `wc -c`):
   ```bash
   oci secrets secret-bundle get \
     --auth instance_principal \
     --secret-id "<ocid1.vaultsecret...>" \
     --query 'data."secret-bundle-content".content' \
     --raw-output | base64 -d | wc -c
   ```

---

## 4. Cloudflare Tunnel and Access

### 4a. Create the tunnel
1. In **Cloudflare Zero Trust → Networks → Tunnels**, create a tunnel named `nambox`.
2. Copy the **Tunnel Token** (`eyJ...`) for `.env` (`CLOUDFLARE_TUNNEL_TOKEN`).
3. Add a **Public Hostname** route on the tunnel:
   - **Subdomain / Domain:** `nambox.<your-domain>`
   - **Service:** `http://nambox:3000` (reachable over the internal `nambox_edge` Docker network — no host ports are published).

### 4b. Protect the web app (Cloudflare Access)
1. In **Cloudflare Zero Trust → Access → Applications**, create a **Self-hosted** application:
   - **Application domain:** `nambox.<your-domain>`
   - **Path:** leave blank (covers the whole app).
   - **Policy 1 (browsers):** `Allow` — Emails = `<your-login-email>` (or your configured IdP).
   - **Policy 2 (`NamBox.app` desktop, `V2-06`):** `Service Auth` — Service Token = `nambox-mac-helper` (so `NamBox.app`'s `mainWindow` authenticates cleanly at the edge via Keychain-injected headers and lands directly on Email + Password + Authenticator TOTP sign-in without a nested Cloudflare browser popup).
2. Result: browsers hitting `https://nambox.<your-domain>` require **Cloudflare Access** first, and then NamBox sign-in (**passkey**, or **Email + Password + 6-digit TOTP** once enrolled — desktop Service Auth is enforced at the edge for `NamBox.app`, while browsers must pass Access Email/IdP auth first).

### 4c. Protect the Mac helper endpoints (Service Token only)
1. In **Cloudflare Zero Trust → Access → Service Auth → Service Tokens**, create a token named `nambox-mac-helper`.
   - Save `CF-Access-Client-Id` and `CF-Access-Client-Secret` in the Mac app's Keychain (D2/D4).
2. Create a second **Self-hosted** Access application for the helper path:
   - **Application domain:** `nambox.<your-domain>`
   - **Path:** `/api/v1/helper/*`
   - **Policy:** `Service Auth` — Service Token = `nambox-mac-helper` (do **not** add an `Allow` email policy here).
3. Result: any browser hitting `https://nambox.<your-domain>/api/v1/helper/...` without the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers is **refused at Cloudflare's edge**.

### 4d. Isolated Oracle VM staging preview (`V2-23`)
Draft PRs are previewed against the standalone `deploy/compose.staging.yml` stack (separate project, volume, network, optional `--profile tunnel` Cloudflare staging tunnel, and 100% synthetic data — zero production variables required). Cloud agents do not deploy directly; the owner runs these steps in order (only start the tunnel **after** seeding succeeds).

Create an untracked `deploy/.env.staging` file (mode `0600`) with these staging-only values — never commit it, and quote any value containing spaces or special characters (avoid unescaped `$`, which Docker Compose interpolates in `--env-file`, and quote values with spaces/parentheses such as passwords or `STAGING_DATABASE_URL` if you `source` the file in bash):

```dotenv
STAGING_POSTGRES_DB=nambox_staging
STAGING_POSTGRES_USER=postgres
STAGING_POSTGRES_PASSWORD=<strong-staging-pg-password>
# Percent-encode reserved URI characters (@ : / ? # % +) in URL passwords; keep NAMBOX_APP_PASSWORD raw in step 2.
STAGING_DATABASE_URL=postgres://nambox_app:<strong-staging-app-password>@postgres_staging:5432/nambox_staging
STAGING_NAMBOX_SECRET_KEYS=1:<base64-32-byte-staging-key>
# Optional overrides (defaults shown):
STAGING_NAMBOX_ALLOWED_HOSTS=staging.nambox.example.test
STAGING_NAMBOX_TENANT_ID=0190e000-0000-7000-8000-000000000001
STAGING_NAMBOX_RP_ID=staging.nambox.example.test
STAGING_NAMBOX_EXPECTED_ORIGIN=https://staging.nambox.example.test
STAGING_NAMBOX_BOOTSTRAP_TOKEN=<one-time-staging-bootstrap-token>
# If you change NAMBOX_STAGING_PORT, also update the named Zero Trust tunnel route to http://nambox_staging:<port>.
NAMBOX_STAGING_PORT=3001
# Optional (only used with --profile tunnel; named Zero Trust tunnels route to http://nambox_staging:3001 by default in Cloudflare Zero Trust):
STAGING_CLOUDFLARE_TUNNEL_TOKEN=<staging-tunnel-token>
# Optional quick-tunnel target (unused for token-authenticated named `tunnel run`):
STAGING_CLOUDFLARE_TUNNEL_TARGET=http://nambox_staging:3001
```

> `docker compose ps` may still show `3000/tcp` from the shared `deploy/Dockerfile` `EXPOSE 3000` line even though staging listens on `PORT: 3001` — this is cosmetic only, and no host ports are published.

```bash
# 1. Start the isolated staging database first and wait until healthy (no host port published).
docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yml up -d --wait postgres_staging
# 2. Bootstrap roles, migrations, and the staging tenant inside the staging network.
#    These vars are NOT mapped into nambox_staging.environment in compose.staging.yml,
#    so pass them explicitly via -e (never commit or echo them).
#    Do NOT pass -e NAMBOX_TENANT_ID — let bootstrap inherit Compose's mapping from deploy/.env.staging
#    so bootstrap, server, and seed-staging.js always use the exact same tenant UUID.
#    Read passwords silently (avoids ~/.bash_history and shell expansion of $, `, \, !).
#    Match POSTGRES_DB / POSTGRES_ADMIN_URL user & db to STAGING_POSTGRES_DB / STAGING_POSTGRES_USER
#    if overridden in deploy/.env.staging. Percent-encode reserved URI characters in POSTGRES_ADMIN_URL,
#    and pass the raw (unencoded) password matching STAGING_DATABASE_URL in NAMBOX_APP_PASSWORD.
read -r -p "STAGING_POSTGRES_DB [nambox_staging]: " POSTGRES_DB; POSTGRES_DB="${POSTGRES_DB:-nambox_staging}"
read -rsp "POSTGRES_ADMIN_URL (match STAGING_POSTGRES_USER/DB; percent-encode URI chars): " POSTGRES_ADMIN_URL; echo
read -rsp "NAMBOX_MIGRATE_PASSWORD (raw): " NAMBOX_MIGRATE_PASSWORD; echo
read -rsp "NAMBOX_APP_PASSWORD (raw, matching decoded STAGING_DATABASE_URL): " NAMBOX_APP_PASSWORD; echo
read -rsp "NAMBOX_VERIFY_PASSWORD (raw): " NAMBOX_VERIFY_PASSWORD; echo
read -rsp "NAMBOX_PURGE_PASSWORD (raw): " NAMBOX_PURGE_PASSWORD; echo
POSTGRES_DB="$POSTGRES_DB" \
POSTGRES_ADMIN_URL="$POSTGRES_ADMIN_URL" \
NAMBOX_MIGRATE_PASSWORD="$NAMBOX_MIGRATE_PASSWORD" \
NAMBOX_APP_PASSWORD="$NAMBOX_APP_PASSWORD" \
NAMBOX_VERIFY_PASSWORD="$NAMBOX_VERIFY_PASSWORD" \
NAMBOX_PURGE_PASSWORD="$NAMBOX_PURGE_PASSWORD" \
NAMBOX_TENANT_NAME='NamBox Staging (Synthetic)' \
  docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yml run --rm --no-deps --build \
    -e POSTGRES_DB -e POSTGRES_ADMIN_URL -e NAMBOX_MIGRATE_PASSWORD -e NAMBOX_APP_PASSWORD \
    -e NAMBOX_VERIFY_PASSWORD -e NAMBOX_PURGE_PASSWORD -e NAMBOX_TENANT_NAME \
    nambox_staging node server/dist/server/src/db/bootstrap.js
unset POSTGRES_ADMIN_URL NAMBOX_MIGRATE_PASSWORD NAMBOX_APP_PASSWORD NAMBOX_VERIFY_PASSWORD NAMBOX_PURGE_PASSWORD
# 3. Start the staging server + Presidio PII/HIPAA-18 service (plus persistent nambox_staged_attachments
#    volume mounted at /data/staged_attachments), wait until healthy, and seed 1,000 synthetic @example.test emails.
docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yml up -d --build --wait nambox_staging presidio_staging \
  && docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yml exec -T nambox_staging \
    env NAMBOX_STAGING=true node server/dist/server/scripts/seed-staging.js \
  && docker compose --env-file deploy/.env.staging -f deploy/compose.staging.yml --profile tunnel up -d cloudflared_staging
# Omit the final `&& ... --profile tunnel ...` line if STAGING_CLOUDFLARE_TUNNEL_TOKEN is not set.
# `presidio_staging` listens on internal port 3000 (`PRESIDIO_URL=http://presidio_staging:3000`) on `nambox_staging_db` with zero host ports published.
```

---

## 5. Server `.env` and database bootstrap

Create an untracked `.env` file alongside `deploy/compose.yml` (mode `0600`):

```dotenv
POSTGRES_DB=nambox
POSTGRES_USER=postgres
POSTGRES_PASSWORD=<strong-random-password>
DATABASE_URL=postgres://nambox_app:<app-role-password>@postgres:5432/nambox
CLOUDFLARE_TUNNEL_TOKEN=<tunnel-token-from-step-4a>
NAMBOX_VAULT_SECRET_ID=<ocid1.vaultsecret...>
NAMBOX_ALLOWED_HOSTS=nambox.<your-domain>
NAMBOX_TENANT_ID=<owner-lowercase-uuid>
NAMBOX_RP_ID=nambox.<your-domain>
NAMBOX_EXPECTED_ORIGIN=https://nambox.<your-domain>
NAMBOX_BOOTSTRAP_TOKEN=<one-time-passkey-enrollment-token>
NAMBOX_CF_ACCESS_CLIENT_ID=<cf-service-token-client-id-from-step-4c>
NAMBOX_CF_ACCESS_CLIENT_SECRET=<cf-service-token-client-secret-from-step-4c>
NAMBOX_GMAIL_ADDRESS=<owner-gmail-address>
NAMBOX_VERIFIED_SEND_AS=<owner-verified-gmail-address>
NAMBOX_STUDY_START=<study-start-iso-utc>
# Optional AI, filing, mail-guard, Zoho/Finance parser & opt-in PDF unlock integrations (omit to keep defaults/disabled):
# NAMBOX_INBOUND_MAIL_SYNC=true
# NAMBOX_OPENROUTER_MODEL=<pinned-openrouter-generative-model>
# NAMBOX_DECISION_MODEL=<pinned-zdr-decision-model, e.g. openai/gpt-4o-mini-2024-07-18>
# NAMBOX_GDRIVE_CLIENT_ID=<google-oauth-client-id-for-drive.file-scope>
# NAMBOX_GDRIVE_CLIENT_SECRET=<google-oauth-client-secret-for-drive.file-scope>
# NAMBOX_GDRIVE_REDIRECT_URI=<google-oauth-redirect-uri>
# NAMBOX_TRUSTED_SENDERS=<comma-separated-trusted-senders-or-domains>
# NAMBOX_SPAM_WATCHDOG_INTERVAL_MINUTES=20
# NAMBOX_ZOHO_PARSER_CMD=/opt/nambox/zoho-worker/parser.py
# NAMBOX_ZOHO_PARSER_TIMEOUT_MS=10000
# NAMBOX_FINANCE_PARSER_CMD=/opt/nambox/finance-worker/parser.py
# NAMBOX_FINANCE_PARSER_TIMEOUT_MS=10000
# PDF_UNLOCK_URL=http://pdf_unlock:5002
```

> - `NAMBOX_BOOTSTRAP_TOKEN` gates first-time passkey enrollment; remove it from `.env` once your passkey is registered.
> - `NAMBOX_CF_ACCESS_CLIENT_ID` and `NAMBOX_CF_ACCESS_CLIENT_SECRET` (must be set together) enforce defense-in-depth service-token verification on `/api/v1/helper/*` inside the server in addition to Cloudflare's edge.
> - `NAMBOX_STUDY_START` (operator-supplied ISO-8601 UTC timestamp, e.g., `YYYY-MM-DDT00:00:00Z`) anchors the 6-month side-by-side / 3-way study window — set it to your actual study start date and keep it unchanged across container restarts (or omit it to default to container startup time).
> - `NAMBOX_GMAIL_ADDRESS` enables the background Gmail worker (`MailWorker`) and on-demand attachment streaming for approved `pdf.file` helper jobs. Leaving it unset disables outbound Gmail execution while keeping the web app usable.
> - `NAMBOX_DECISION_MODEL` (optional) configures the explicitly pinned ZDR Decision Model version (`V2-15`); an invalid/unpinned value logs a warning and disables only the Decision Model tier without aborting server startup.
> - `NAMBOX_GDRIVE_CLIENT_ID`, `NAMBOX_GDRIVE_CLIENT_SECRET`, and `NAMBOX_GDRIVE_REDIRECT_URI` (optional) are forwarded to `FilingRouteDeps` for Google Drive `drive.file`-only filing (`V2-26`); server-side PKCE verifier storage (`onPkceCreated`) and the OAuth callback/token-exchange route are not yet wired, so `POST /api/v1/filing/drive/auth-url` intentionally fails closed with `503` until that handler lands.
> - `NAMBOX_TRUSTED_SENDERS` (optional) accepts a comma-separated list of trusted sender email addresses or domains added to the Mixed-Sender Protection and Spam Rescue Watchdog allowlist (`server/src/guards/`).
> - `NAMBOX_SPAM_WATCHDOG_INTERVAL_MINUTES` (optional) sets the Spam Rescue Watchdog background scan interval in minutes (defaults to `20`, clamped to `15`–`30` minutes in `server/src/server.ts`); background scans only run when `NAMBOX_INBOUND_MAIL_SYNC=true` (and `NAMBOX_GMAIL_ADDRESS` is set).
> - `NAMBOX_ZOHO_PARSER_CMD` / `NAMBOX_ZOHO_PARSER_TIMEOUT_MS` (`V2-27`, `server/src/zoho/parserSlot.ts`) and `NAMBOX_FINANCE_PARSER_CMD` / `NAMBOX_FINANCE_PARSER_TIMEOUT_MS` (`W2-D1`/`W2-D2`, `server/src/finance/parserSlot.ts`, JSON v2 parse-only contract backward-compatible with v1) configure isolated Python parser worker slots (optional, forwarded in `deploy/compose.yml`). When unset, NamBox fails closed (`503 parser_not_configured`) and never spawns a subprocess; timeouts default to `10000` ms (values `< 500` fall back to `10000`, capped at `30000` ms). Because `deploy/Dockerfile` ships a minimal Node.js image without Python baked in, see [`zoho-worker/README.md`](../zoho-worker/README.md) and [`finance-worker/README.md`](../finance-worker/README.md) for container-side read-only mount setup and supplying either a standalone Linux Arm64 executable or a thin `python3` overlay image.
> - **Opt-in RAM-only PDF unlock sidecar (`W2-D4`, `PDF_UNLOCK_URL`):** `deploy/compose.yml` defines an optional `pdf_unlock` service (`pdf-unlock/`, pinned `PyMuPDF==1.28.2`, `profiles: ["pdf-unlock"]`, `read_only: true`, `no-new-privileges: true`, `cap_drop: [ALL]`, `256M` RAM cap, isolated on `nambox_pdf_unlock` `internal: true` network, `PDF_UNLOCK_PORT=5002`, zero host ports, zero disk writes/logging). It is disabled by default; `nambox` only calls `PDF_UNLOCK_URL` (`http://pdf_unlock:5002`) when **both** the operator starts the profile (`docker compose -f deploy/compose.yml --profile pdf-unlock up -d`) **and** the tenant explicitly opts in via `allow_server_pdf_unlock: true` (default `false`, keeping Mac-only `qpdf` as the default zero-server-password path).
> - **Encrypted reply attachment staging (`NAMBOX_STAGED_ATTACHMENTS_DIR`):** Both `deploy/compose.yml` and `deploy/compose.staging.yml` mount a persistent Docker volume (`nambox_staged_attachments`) at `/data/staged_attachments` (`node:node`-owned via `deploy/Dockerfile`) for AES-256-GCM staged reply attachments (`D9`, wiped deterministically on send/draft/cancel/expiry/logout/`401`/erase).
> - **Live Presidio PII/HIPAA-18 scrubbing (`V2-01`, `D12`):** `deploy/compose.yml` wires `PRESIDIO_URL=http://presidio:5001` against the internal always-on `presidio` service (`restart: unless-stopped`, `PRESIDIO_PORT=5001`, zero published host ports) so live `V2-01` Patient cloud scrubbing stays available across host reboots and container restarts.
> - **PWA manifest & iPhone Shortcuts behind Cloudflare Zero Trust:** `/manifest.webmanifest` is served same-origin with `Content-Type: application/manifest+json; charset=utf-8` (`server/src/web/static.ts`) for adaptive Tablet/Phone installability. When hosting behind Cloudflare Zero Trust, iPhone Apple Shortcuts posting to `POST /api/v1/capture` with a scoped NamBox capture bearer token can include optional `CF-Access-Client-Id` and `CF-Access-Client-Secret` service token headers (see `server/src/capture/tokens.ts`) so requests pass Cloudflare Access cleanly.
> - **Remote MCP Edge Configuration (`V2-35`, `/mcp`):** When connecting remote OAuth 2.1 + PKCE (`S256`) MCP clients through Cloudflare Access, create a narrowly scoped Cloudflare Access **Bypass** application ONLY for the three token/discovery endpoints: `/.well-known/oauth-authorization-server`, `/mcp/oauth/token`, and `/mcp` (each protected at the NamBox server by OAuth 2.1 + PKCE `S256` short-lived Bearer tokens, sliding-window rate limits, workspace allowlists, hard PHI/Vault blocks, and the tenant Kill Switch). Keep Cloudflare Access **AND** owner passkey/TOTP session strictly protecting `/mcp/oauth/authorize` and `/api/v1/mcp/*`.
> - Before approved Gmail actions can run on a fresh install, once `nambox` is running (`docker compose -f deploy/compose.yml up -d`), save your Gmail App Password into NamBox's sealed `SecretStore` via stdin (never in `.env`, tracked files, or command arguments):
>
> ```bash
> printf '%s' '<gmail-app-password>' | docker compose -f deploy/compose.yml exec -T nambox \
>   npm --prefix server run secret:put -- gmail_app_password
> ```

Validate the compose configuration without leaking secrets:

```bash
docker compose -f deploy/compose.yml config --no-interpolate
```

Start Postgres first (passing a placeholder for `NAMBOX_SECRET_KEYS`, which Postgres does not read, so database bootstrap and recovery do not depend on Vault):

```bash
NAMBOX_SECRET_KEYS=unused-for-postgres \
  docker compose -f deploy/compose.yml up -d postgres
```

Run the idempotent one-shot database bootstrap (creates `nambox_migrate`, `nambox_app`, `nambox_verify`, and `nambox_purge` with `NOBYPASSRLS`, applies all Drizzle migrations, and initializes the owner tenant + registry; optionally pass `NAMBOX_TENANT_NAME`, defaulting to `"Owner"`). Pass `NAMBOX_SECRET_KEYS=unused-for-bootstrap` (so Compose interpolation in `deploy/compose.yml` does not require Vault yet; `bootstrap.ts` never reads it), pass `-e POSTGRES_DB` explicitly (otherwise `bootstrap.ts` falls back to `'nambox'`), and **omit** `-e NAMBOX_TENANT_ID` so Compose inherits `NAMBOX_TENANT_ID` from `deploy/.env`. Read passwords silently to avoid `~/.bash_history` and shell expansion, percent-encode reserved URI characters in `POSTGRES_ADMIN_URL`, and keep `NAMBOX_*_PASSWORD` raw (matching the decoded `DATABASE_URL` password):

```bash
IFS= read -r -p "POSTGRES_DB (must match deploy/.env) [nambox]: " POSTGRES_DB; POSTGRES_DB="${POSTGRES_DB:-nambox}"
IFS= read -rsp "POSTGRES_ADMIN_URL (match POSTGRES_USER/DB; percent-encode URI chars): " POSTGRES_ADMIN_URL; echo
IFS= read -rsp "NAMBOX_MIGRATE_PASSWORD (raw): " NAMBOX_MIGRATE_PASSWORD; echo
IFS= read -rsp "NAMBOX_APP_PASSWORD (raw, matching decoded DATABASE_URL): " NAMBOX_APP_PASSWORD; echo
IFS= read -rsp "NAMBOX_VERIFY_PASSWORD (raw): " NAMBOX_VERIFY_PASSWORD; echo
IFS= read -rsp "NAMBOX_PURGE_PASSWORD (raw): " NAMBOX_PURGE_PASSWORD; echo
NAMBOX_SECRET_KEYS=unused-for-bootstrap \
POSTGRES_DB="$POSTGRES_DB" \
POSTGRES_ADMIN_URL="$POSTGRES_ADMIN_URL" \
NAMBOX_MIGRATE_PASSWORD="$NAMBOX_MIGRATE_PASSWORD" \
NAMBOX_APP_PASSWORD="$NAMBOX_APP_PASSWORD" \
NAMBOX_VERIFY_PASSWORD="$NAMBOX_VERIFY_PASSWORD" \
NAMBOX_PURGE_PASSWORD="$NAMBOX_PURGE_PASSWORD" \
NAMBOX_TENANT_NAME="${NAMBOX_TENANT_NAME:-Owner}" \
  docker compose -f deploy/compose.yml run --rm --no-deps \
    -e POSTGRES_DB -e POSTGRES_ADMIN_URL -e NAMBOX_MIGRATE_PASSWORD -e NAMBOX_APP_PASSWORD \
    -e NAMBOX_VERIFY_PASSWORD -e NAMBOX_PURGE_PASSWORD -e NAMBOX_TENANT_NAME \
    nambox node server/dist/server/src/db/bootstrap.js
unset POSTGRES_ADMIN_URL NAMBOX_MIGRATE_PASSWORD NAMBOX_APP_PASSWORD NAMBOX_VERIFY_PASSWORD NAMBOX_PURGE_PASSWORD
```

---

## 6. Start NamBox with the Vault key

Fetch `NAMBOX_SECRET_KEYS` from Oracle Vault into a shell variable (never written to `deploy/.env`; note that Docker Engine stores container `environment:` values in root-only `/var/lib/docker/containers/<id>/config.v2.json`):

```bash
set -euo pipefail
set -a; source deploy/.env; set +a
NAMBOX_SECRET_KEYS="$(oci secrets secret-bundle get \
  --auth instance_principal \
  --secret-id "${NAMBOX_VAULT_SECRET_ID:?missing NAMBOX_VAULT_SECRET_ID}" \
  --query 'data."secret-bundle-content".content' \
  --raw-output | base64 -d)"
test -n "$NAMBOX_SECRET_KEYS"
NAMBOX_SECRET_KEYS="$NAMBOX_SECRET_KEYS" \
  docker compose -f deploy/compose.yml up -d nambox presidio cloudflared
```

---

## 7. Verification checklist

1. **Local health inside Docker:**
   ```bash
   docker compose -f deploy/compose.yml exec nambox \
     node -e "fetch('http://127.0.0.1:3000/health').then(r => r.json()).then(console.log)"
   ```
2. **No host ports published:**
   ```bash
   docker compose -f deploy/compose.yml ps
   ```
   Confirm `PORTS` is empty for `postgres`, `nambox`, `presidio`, and `cloudflared`.
3. **Cloudflare Access browser gate & passkey login:** Open `https://nambox.<your-domain>` in a private window — confirm Cloudflare Access prompts before NamBox loads, and then NamBox prompts for your passkey.
4. **Helper endpoint isolation check:** Open `https://nambox.<your-domain>/api/v1/helper/jobs/claim` in a browser without the service token — confirm Cloudflare Access refuses the request.
5. **Helper service token check (verifies Cloudflare edge pass-through and returns `401` from NamBox without a paired device token):**
   ```bash
   curl -i -X POST -H "Content-Type: application/json" \
     -H "CF-Access-Client-Id: <id>" -H "CF-Access-Client-Secret: <secret>" \
     -d '{}' "https://nambox.<your-domain>/api/v1/helper/jobs/claim"
   ```
   Confirm Cloudflare Access lets the request through to NamBox.
