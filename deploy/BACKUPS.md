# Backups and Weekly Restore Check (F3)

NamBox runs a nightly encrypted Postgres dump to Oracle Object Storage or Cloudflare R2
and a weekly automatic restore verification into a scratch database
(`docs/superpowers/specs/2026-12-14-mvp-design.md` §9).

## How it works

1. **Dump & encrypt (`deploy/backup.sh`):**
   - Dumps the live Postgres database via `docker compose exec -T postgres pg_dump`.
   - Compresses (`gzip`) and encrypts with **AES-256-GCM** using `NAMBOX_BACKUP_KEYS`
     (`version:base64` format, matching `NAMBOX_SECRET_KEYS`), with a fresh 12-byte
     nonce and authenticated header (`NBXBKP01` + key version).
   - Uploads `nightly/nambox-<timestamp>.pgdump.enc` to Oracle Object Storage via
     the `oci` CLI (`oci`, default — using Instance Principals on Oracle Arm64 VMs)
     or to Cloudflare R2 (`r2`, 10 GB free / $0 egress, off-cloud via built-in SigV4 HTTPS).
   - On Sundays UTC (or with `NAMBOX_FORCE_WEEKLY=1`), also uploads
     `weekly/nambox-<timestamp>.pgdump.enc`.
   - Prunes expired backups to retain **14 nightly** and **8 weekly** copies.
2. **Weekly restore test (`deploy/restore-check.sh`):**
   - Downloads and decrypts the latest backup into a private temporary directory (`0700`, `umask 077`).
   - Creates an ephemeral scratch database, restores the SQL dump with `ON_ERROR_STOP=1`,
     and verifies exact row counts match across every `public` and `telemetry` table.
   - Drops the scratch database and deletes temporary files in an `EXIT` trap.

## Required environment variables

Set these in an untracked `chmod 0600` host env file (pointed to by `NAMBOX_ENV_FILE`)
or via Oracle Vault injection at runtime — **never** commit keys, tokens, or bucket names:

| Variable | Purpose |
| --- | --- |
| `NAMBOX_BACKUP_KEYS` | Comma-separated `version:base64` 32-byte AES-256 keys (e.g. `1:<44-char-base64>`) |
| `NAMBOX_BACKUP_STORAGE` | `oci` (default), `r2` (Cloudflare R2), or `local` (for offline/staging runs) |
| `NAMBOX_OCI_BUCKET` | Oracle Object Storage bucket name (when `oci`) |
| `NAMBOX_OCI_NAMESPACE` | Optional Oracle Object Storage namespace |
| `NAMBOX_OCI_AUTH` | Optional `oci` auth mode (e.g. `instance_principal`) |
| `NAMBOX_OCI_PREFIX` | Optional object key prefix inside the Oracle bucket |
| `NAMBOX_R2_ACCOUNT_ID` | Cloudflare R2 account ID (when `r2`) |
| `NAMBOX_R2_BUCKET` | Cloudflare R2 bucket name (when `r2`) |
| `NAMBOX_R2_ACCESS_KEY_ID` | Cloudflare R2 scoped S3 API access key ID (when `r2`, object read+write only) |
| `NAMBOX_R2_SECRET_ACCESS_KEY` | Cloudflare R2 S3 API secret access key (when `r2`) |
| `NAMBOX_R2_PREFIX` | Optional object key prefix inside the R2 bucket |
| `NAMBOX_R2_ENDPOINT` | Optional S3-compatible endpoint override (defaults to `https://<accountId>.r2.cloudflarestorage.com`) |
| `NAMBOX_R2_TIMEOUT_MS` | Optional HTTP timeout in ms for R2 requests (`server/src/backup/cli.ts`) |
| `NAMBOX_BACKUP_LOCAL_DIR` | Local directory path (when `NAMBOX_BACKUP_STORAGE=local`) |
| `NAMBOX_FORCE_WEEKLY` | Set to `1` to also upload a `weekly/` snapshot outside Sunday UTC |
| `NAMBOX_BACKUP_TIER` | Optional tier (`nightly` or `weekly`) for `deploy/restore-check.sh` |
| `NAMBOX_RESTORE_EXACT` | Defaults to `1` (exact row-count match); set to `0` to allow live-write tolerance |
| `NAMBOX_ENV_FILE` | Path to the untracked `0600` host env file sourced by `backup.sh` and `restore-check.sh` |

## Host scheduling (example cron / systemd)

Build the server once before scheduling (`cd server && npm run build`):

```cron
# Nightly encrypted backup at 02:15 UTC
15 2 * * * NAMBOX_ENV_FILE=/etc/nambox/backup.env /opt/nambox/deploy/backup.sh >> /var/log/nambox-backup.log 2>&1

# Weekly scratch restore verification on Sunday at 03:15 UTC
15 3 * * 0 NAMBOX_ENV_FILE=/etc/nambox/backup.env /opt/nambox/deploy/restore-check.sh >> /var/log/nambox-restore-check.log 2>&1
```

## Key rotation

1. Add a new key version alongside the old one: `NAMBOX_BACKUP_KEYS="1:<old>,2:<new>"`.
2. New backups seal with version `2`; historical backups sealed with `1` remain decryptable.
3. Once all retained backups (14 nightly + 8 weekly) are sealed by version `2`, retire version `1`.
