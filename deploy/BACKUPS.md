# Backups and Weekly Restore Check (F3)

NamBox runs a nightly encrypted Postgres dump to Oracle Object Storage and a
weekly automatic restore verification into a scratch database
(`docs/superpowers/specs/2026-12-14-mvp-design.md` §9).

## How it works

1. **Dump & encrypt (`deploy/backup.sh`):**
   - Dumps the live Postgres database via `docker compose exec -T postgres pg_dump`.
   - Compresses (`gzip`) and encrypts with **AES-256-GCM** using `NAMBOX_BACKUP_KEYS`
     (`version:base64` format, matching `NAMBOX_SECRET_KEYS`), with a fresh 12-byte
     nonce and authenticated header (`NBXBKP01` + key version).
   - Uploads `nightly/nambox-<timestamp>.pgdump.enc` to Oracle Object Storage via
     the `oci` CLI (using Instance Principals by default on Oracle Arm64 VMs).
   - On Sundays UTC (or with `NAMBOX_FORCE_WEEKLY=1`), also uploads
     `weekly/nambox-<timestamp>.pgdump.enc`.
   - Prunes expired backups to retain **14 nightly** and **8 weekly** copies.
2. **Weekly restore test (`deploy/restore-check.sh`):**
   - Downloads and decrypts the latest backup into a private temporary directory (`0700`, `umask 077`).
   - Creates an ephemeral scratch database, restores the SQL dump with `ON_ERROR_STOP=1`,
     and verifies exact row counts match across every `public` and `telemetry` table.
   - Drops the scratch database and deletes temporary files in an `EXIT` trap.

## Required environment variables

Set these in an untracked host env file (pointed to by `NAMBOX_ENV_FILE`) or via
Oracle Vault injection at runtime — **never** commit keys or bucket names:

| Variable | Purpose |
| --- | --- |
| `NAMBOX_BACKUP_KEYS` | Comma-separated `version:base64` 32-byte AES-256 keys (e.g. `1:<44-char-base64>`) |
| `NAMBOX_BACKUP_STORAGE` | `oci` (default) or `local` (for offline/staging runs) |
| `NAMBOX_OCI_BUCKET` | Oracle Object Storage bucket name (when `oci`) |
| `NAMBOX_OCI_NAMESPACE` | Optional Oracle Object Storage namespace |
| `NAMBOX_OCI_AUTH` | Optional `oci` auth mode (e.g. `instance_principal`) |
| `NAMBOX_OCI_PREFIX` | Optional object key prefix inside the bucket |
| `NAMBOX_BACKUP_LOCAL_DIR` | Local directory path (when `NAMBOX_BACKUP_STORAGE=local`) |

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
