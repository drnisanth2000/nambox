---
name: nambox-creator-agency-pack
description: Architecture, locked tool stack, compliance gates (ASCI SGI Dec 29 2026, ASCI/FTC, code-checked citations, HeyGen credit caps), editing/audio-mix spec (Pixel Village + Moonshot Month-1 learn-then-cancel -> HyperFrames), Notion Kanban adapter, free YouTube API outlier engine, affiliate matcher, Astro (astro.build) SEO/GEO blog syndication, NamBox+Listmonk+Cal.com+Razorpay/Zoho CRM, Playlist-to-Book/Course monetization ladder, and 13-stage minimal-intervention SOP for the NamBox Creator Pack & Digital Agency OS. Use whenever building, planning, or operating Creator Pack features in drnisanth2000/nambox.
---

# NamBox Creator Pack & Digital Agency OS

## Clean-Room & Core Invariants
1. **100% Clean-Room AGPL-3.0:** Lives strictly in `drnisanth2000/nambox`. Never reference or copy `nison-private`.
2. **Thin Core (`V2-25`):** Zero duplicate Postgres tables; use canonical `records`/`record_versions`, `action_proposals`, and `audit_events`.
3. **Minimal Intervention ("Nothing leaves without you"):** Every paid render, external publish, Astro blog commit, DM/email reply, or brand deal goes through an exact-hash NamBox Proposal Card (`Do it!`). Telegram is **notify + deep-link only** (Decision 129).

## Locked Channel & Cloud Tool Stack
- **4 Pillars (English):** `wellness_healthcare`, `ai_in_healthcare`, `finance_for_doctors`, `health_and_spirituality`.
- **Presenter & Voice:** HeyGen Pro ($49/mo, 1,000 credits/mo) — **Avatar 6 Pro + Professional Voice Clone** (skip ElevenLabs; keep avatar on screen **35–40%** so 1,000 credits covers 8–15 episodes; use transparent/alpha matte for Behind-the-Person captions).
- **Motion Graphics:** **HyperFrames** (Apache-2.0 HTML/CSS/GSAP -> MP4; always run `hyperframes check`, telemetry off, `/dev/shm` + pinned Chromium in Cloud Run). Skip `vox.style`, `Higgsfield`, and browser-clicking bots on Canva.
- **Design Reference Packs:**
  - Owner's purchased *The Pixel Village* pack -> Golden Design Spec for Vox / Johnny Harris / MagnatesMedia templates (`vox_paper`, `magnates_dark`, Match & Move tumble, 8–12 fps stop-motion jitter, 35mm grain).
  - **Moonshot Pro (`makemoonshot.co`) — Month-1 Learn-Then-Cancel:** Study signature presets in Month 1 (`paper_hook`, `marginalia`, `big_figure`, `riso_schematic`/`blackboard`, `kraft_gallery`, `behind_person_captions`, `editorial_grain`/`desi_bold`), port them into HyperFrames HTML/CSS/GSAP, then cancel Moonshot Pro for $0/render agency margins.
  - **Canva Pro:** Optional 60-sec manual thumbnail/cover polish only — never browser-automated.
- **3-Layer FFmpeg Audio Mix:** Voiceover `-14 LUFS` (top) > Micro SFX `-22 to -26 dB` (subtle nudges) > Royalty-free Music Bed `-28 to -32 dB` (`sidechaincompress` ducking). Music strictly from **YouTube Audio Library / Google Lyria** (never commercial YouTube Music).
- **B-Roll, Cutouts, Thumbnails & Research:** Google AI Ultra (Gemini API, NotebookLM, **Flow/Veo** for 20–25% B-roll, **Nano Banana / Whisk** for 3 A/B thumbnails & editorial cutouts, 30 TB Drive).
- **Cloud Compute & Publishing:** Google Cloud Run Free Tier / GitHub Actions + self-hosted **Postiz** (or official OAuth APIs) for YouTube (16:9 + Shorts), LinkedIn, Facebook, X, Instagram Reels.

## Fail-Closed Compliance Gates
- **Code Citations (Decisions 45–47):** Every clinical/financial claim must pass source existence, exact quote match, locator presence, and non-retracted/non-repealed status before approval.
- **ASCI / FTC Paid Partnership (Decision 34):** Brand-deal episodes block approval unless paid-partnership disclosure is attached.
- **India ASCI SGI & MeitY AI Labelling (Eff. Dec 29, 2026):** Any Avatar 6 or AI B-roll episode sets `contains_synthetic_media: true`, YouTube `containsSyntheticMedia` flag, and blocks approval unless SGI disclosure is attached.
- **Spending Cap & Kill Switch (Decision 138):** Block approval if estimated HeyGen credits exceed episode/monthly cap or Kill Switch is ON.

## Cloud Folder Tree
- `00_brand_identity/` (`brand_guide.json`, `avatar_config.json`, `affiliate_catalog.json`, `logos/`, `intro_outro/`, `sfx_and_music/`)
- `01_inbox_ideas/`
- `02_active_episodes/EP###_<slug>/` (`01_script_and_storyboard.docx`, `storyboard.json`, `02_raw_assets/`, `03_vox_scenes/`, `04_final_exports/`, `publish_manifest.json`)
- `99_archive/2027/EP###_<slug>/` (auto-moved after all target platforms confirm publish receipts).

## Growth, Kanban, Astro SEO, CRM & Monetization
- **Topic Kanban (Zero Bloat):** Keep **Notion Kanban** (imported from Google Sheet) via a thin Notion API/MCP adapter (~150 LOC) rather than rebuilding a Notion clone inside NamBox today.
- **Free Outlier Engine:** Weekly YouTube Data API v3 scanner (`views / channel_median_views >= 3x`) + Google Trends -> Notion `Backlog` / `Hot Now` (skip paid VidIQ/1of10 initially).
- **A/B Packaging & Analytics:** Generate **3 Title/Thumbnail variants** per episode for YouTube native **Test & Compare**; pull 48h/7d YouTube Analytics + Meta/LinkedIn/Astro analytics into a weekly Strategy Scorecard.
- **Script-Time Affiliate Matcher:** Match up to 2–3 relevant products from `affiliate_catalog.json` + ASCI/FTC disclosure into YT description, pinned comment, Astro blog comparison box, and DM flows.
- **Astro (`astro.build`) Auto-Syndication (Decision 122 / Q76):** Commit canonical Markdown + citations + YT embed + affiliate box + lead-magnet opt-in as `.mdx` to `src/content/blog/` via GitHub API -> Cloudflare Pages ($0/mo, 0 KB JS, 100/100 mobile speed) with `MedicalWebPage` / `FAQPage` JSON-LD E-E-A-T/AEO/GEO schema.
- **Lean CRM ($0/mo Core):** **NamBox Core** (`records` + `record_relations` + `MyBox -> LifeMap`) as Source-of-Truth CRM + **Listmonk** (Decision 35, self-hosted email drips/newsletters) + **Cal.com** (discovery call booking) + **Razorpay / Zoho Billing** (Decision 70, checkout & GST invoicing).
- **Playlist -> Book / Course / Digital Products (Decisions 100 & 102):** Tag every episode with `course_or_book_module` -> Comment-to-DM Lead Magnet -> NamBox CRM + Listmonk nurture -> Paid PDFs/Skills (₹299–₹4,999) -> Astro Course Pages + Razorpay/Zoho (₹9,999–₹49,999) -> Amazon KDP/Pothi Books.
- **Agency Scale (Decision 14):** Multi-tenant client workspaces onboarded via 10-question interview; inbound Brand Deal analyzer checks rate cards & flags perpetual AI-likeness clauses; weekly outbound agency pitches queued in Outbox.
