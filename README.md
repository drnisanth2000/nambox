# NamBox

**One inbox. One outbox. Nothing leaves without you.**

NamBox works beside the apps you already use. It reads only what you pick,
proposes what to do, and acts only after you approve.

## What is in this repository

First Release code, tests, containers, and product records live here:

- **[`server/`](server/)** — Node 22 + TypeScript + Hono + Postgres 17 (Drizzle migrations, RLS, hash-chained audit log, passkey auth, Gmail IMAP/SMTP sync & outbox worker, Presidio encoder + leak check, OpenRouter AI + rules/study/budgets, PDF filing proposals, helper device pairing & attachment streaming, encrypted backups)
- **[`web/`](web/)** — React + TypeScript + Vite web client (Today, Approvals, Outbox, Clean-up, Rules, Settings, Setup, Passkey login)
- **[`mac/`](mac/README.md)** — Unsigned ad-hoc-signed Electron shell for Apple silicon plus local helper runtime (first-run pairing modal, origin-bound Keychain credentials, PDF filing & folder clean-up, local `qpdf` unlock adapter)
- **[`presidio/`](presidio/README.md)** — Python 3.12 + spaCy + Presidio analyzer with custom Indian ID recognizers (Aadhaar, PAN, GSTIN, IFSC, phone/account patterns)
- **[`deploy/`](deploy/README.md)** — Production Docker Compose stack (Arm64), Cloudflare Tunnel/Access + Oracle Vault runbook, and encrypted nightly backups + weekly restore checks ([`deploy/BACKUPS.md`](deploy/BACKUPS.md))
- **[`design/screens/`](design/screens/README.md)** — Every screen as a picture and as plain HTML
- **[`docs/product-notes-brief.md`](docs/product-notes-brief.md)** — Live product brief, decision register (§4), and §11 contracts
- **[`docs/product-notes-history.md`](docs/product-notes-history.md)** — Earlier discussion (rounds 1–43, frozen)
- **[`AGENTS.md`](AGENTS.md)** — Instructions for all agents and contributors
- **[`LICENSE`](LICENSE)** (AGPL-3.0) and **[`CONTRIBUTING.md`](CONTRIBUTING.md)**

## Quick local checks

On a fresh clone, install dependencies first:

```sh
npm --prefix server ci && npm --prefix web ci
python3 -m pip install -r presidio/requirements.txt
```

Then run the local checks:

```sh
npm --prefix server run typecheck && npm --prefix server run build
npm --prefix web run typecheck && npm --prefix web test && npm --prefix web run build
npm --prefix mac test
PYTHONPATH=presidio python3 -m unittest discover -s presidio/tests
```

All names and data shown on the screens and in tests are invented.
