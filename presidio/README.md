# Presidio service

Finds names, places and Indian ID numbers in mail text before anything goes to
the AI (decision 135; MVP design §5 and §9). It only **finds**: it returns
where each item is and what kind it is. The server's encoder
(`server/src/ai/encode/`) does the replacing, so this service never changes,
stores or logs text.

- **People and places:** spaCy's small English model.
- **Companies:** the model plus a pattern for legal suffixes (Pvt Ltd, LLP,
  Bank, Hospital, Traders, & Co …), since the small model misses most Indian
  company names.
- **Indian IDs (NamBox's own):** Aadhaar (with its check digit), PAN, GSTIN,
  IFSC, mobile numbers, and any 9–18 digit run as a possible bank account.

It is a first line, not the last: the leak check (C3) runs after it and fails
closed.

## API

| Request | Answer |
|---|---|
| `POST /analyze` with `{"text": "..."}` (at most 64 KB) | `{"findings": [{"type", "start", "end", "score"}]}` |
| `GET /health` | `{"ok": true}` |

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PRESIDIO_HOST` | `0.0.0.0` | Bind address for the HTTP server (`presidio/app.py`) |
| `PRESIDIO_PORT` | `3000` (`5001` in `deploy/compose.yml`) | Listening port (also used by the container `HEALTHCHECK`) |

## Build and test

```sh
docker build -t nambox-presidio presidio/          # runs the tests inside the build
docker buildx build --platform linux/arm64 presidio/  # the Oracle server's architecture
```

The tests can also run without Docker, with the packages in
`requirements.txt` installed: `cd presidio && python -m unittest discover -s tests`.

Memory: about 700 MB with the small model (design §9). It is meant to sit in
the NamBox Docker set with no published port, reachable only by the server.
