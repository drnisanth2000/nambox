# NamBox Creator Pack & Agency OS — Complete 6-Block Vertical Goal-Block Plan

Status: **Owner-Approved Scope (2027-01-01)** · Target Repository: `drnisanth2000/nambox` (public AGPL-3.0, 100% clean-room; zero references to `nison-private`).

## 1. Scope & Honored NamBox Decisions

The Creator Pack turns NamBox into a cloud-automated, minimal-intervention editorial documentary & digital agency OS built directly on NamBox's canonical Postgres core (`records`/`record_versions`, `action_proposals`, `audit_events`) — **zero new Postgres tables** (`V2-25`) and **zero new runtime npm dependencies** in Block 1 (`AGENTS.md` Rule 6).

| Honored Decision | How the Creator Pack Enforces It |
|---|---|
| **Decisions 3, 14, 93 & 119** (CRM, Agency Sub-Accounts & Two-Track) | NamBox Core (`records` + `record_relations` + `MyBox → LifeMap`) is the Source-of-Truth CRM (`Lead → Qualified → Discovery → Proposal → Retainer Client / Course Buyer`), paired with self-hosted **Listmonk** (email drips), **Cal.com** (booking), and **Razorpay / Zoho Billing** (checkout/GST). Keep **Notion** as the mobile Kanban UI today via a thin API/MCP adapter (~150 LOC, zero NamBox UI bloat). |
| **Decisions 33–35** (Creator Template & Brand Deals) | Ideas & voice notes become drafted, scheduled multi-platform posts; brand-deal episodes **block approval** unless ASCI (India) / FTC (US) paid-partnership disclosure is attached; newsletters & lead-magnet drips run via unmodified self-hosted **Listmonk**. |
| **India ASCI SGI & MeitY IT Rules (Eff. Dec 29, 2026)** | Synthetic presenter/B-roll episodes automatically set `contains_synthetic_media: true`, map to YouTube's `containsSyntheticMedia` API flag, and require ASCI Synthetically Generated Information (SGI) disclosure before approval. |
| **Decisions 42–44** (Official APIs First) | Official OAuth APIs first (HeyGen API, Google Drive API, Notion API, GitHub API for Astro, YouTube/Meta/LinkedIn/X APIs or self-hosted Postiz); **never** fragile browser-clicking bots (including no Canva browser automation). |
| **Decisions 45–47** (Research & Real Citations) | Every clinical or financial claim is checked in code against the episode's source store (source exists, exact quote matches, page/section locator present, not retracted/repealed) before production approval. |
| **Decisions 100 & 102** (Canonical Markdown → Multi-Format & Courses) | One canonical Markdown + `storyboard.json` + `.docx` record fans out to 16:9 YouTube, 9:16 Shorts/Reels, 1080×1350 carousels, **Astro (`astro.build`)** SEO/GEO blog posts, Lead Magnets, Courses, and Amazon KDP/Pothi Books. |
| **Decision 122 / Q76 (Owner-selected: Astro)** | Owner-selected in this session (pending formal brief update in `docs/product-notes-brief.md` when Phase 3 merges): approved episodes auto-syndicate as native `.mdx` files to an **Astro (`astro.build`)** site hosted on Cloudflare Pages (\$0/mo, 0 KB JS default, 100/100 mobile speed) with physician author bio, verified citations, YouTube embed, affiliate box, and `MedicalWebPage` / `FAQPage` JSON-LD schema. |
| **Decision 129** (Telegram Notify Only) | Telegram sends 1-line status pings + deep links; exact-hash approvals always happen inside NamBox. |
| **Decisions 137–139 & `V2-36`** ("Nothing leaves without you") | 2-minute phone Proposal Cards (`Do it!`) + Outbox (`Scheduled · Running / Queue · Done / History`) + HeyGen credit spending caps + Kill Switch + no-duplicate guard + exact-byte `action_hash` binding + external receipts. |

---

## 2. Locked Channel, Visual Craft & Cloud Tool Stack (Jan 1, 2027)

- **4 Content Pillars (English):**
  1. `wellness_healthcare` — Wellness & Healthcare
  2. `ai_in_healthcare` — AI in Healthcare (practical innovations for doctors)
  3. `finance_for_doctors` — Finance for Busy Healthcare Professionals
  4. `health_and_spirituality` — Health & Spirituality
- **Presenter & Voice:** **HeyGen Pro ($49/mo, 1,000 credits/mo)** — **Avatar 6 Pro + HeyGen Professional Voice Clone** (skip ElevenLabs; keep avatar on screen **~35–40%** of each 8-min episode so 1,000 credits/mo covers ~8–15 full episodes; export transparent/alpha matte when using Behind-the-Person captions).
- **Motion Graphics Engine & Visual Craft:**
  - **HyperFrames** (Apache-2.0 HTML/CSS/GSAP → MP4) running headless in Cloud Run (always run `hyperframes check` pre-render, disable telemetry via env var, configure `/dev/shm` + pinned Chromium).
  - **Design Reference Packs:**
    1. **Owner's Purchased *The Pixel Village* Pack** (Golden Design Spec for Vox / Johnny Harris / MagnatesMedia layouts, paper/film textures, Match & Move tumble, 8–12 fps stop-motion collage jitter, 35mm vintage grain).
    2. **Moonshot Pro (`makemoonshot.co`) — Month-1 Learn-Then-Cancel Strategy:** Use Moonshot Pro in Month 1 only to benchmark signature short-form presets (`Paper Hook`, `Marginalia`, `Big Figure`, `Riso Schematic / Blackboard`, `Kraft Gallery`, `Behind-the-Person Captions`, `Editorial Grain / Desi Bold`), port the winning recipes into HyperFrames HTML/CSS/GSAP, then **cancel Moonshot Pro** for \$0/render agency margins forever.
    3. **Canva Pro:** Used *only* for optional 60-sec manual thumbnail/eBook cover polish — **never** browser-clicked for video rendering.
  - **2 CSS Themes:** `vox_paper` (warm archival paper `#F6F1E7`, yellow marker highlights, coral/teal accents) and `magnates_dark` (dark slate/charcoal, 35mm grain, gold/crimson stat counters).
  - **Modular HyperFrames Template Pack:** `paper_highlight`, `paper_hook`, `marginalia`, `big_figure`, `animated_chart`, `timeline`, `cutout_board` (with 8–12 fps stop-motion jitter & kraft gallery mode), `org_chart_nodes`, `map_route`, `riso_schematic` / `blackboard`, `ui_3d_card`, `comparison_split` (Match & Move tumble), `behind_person_captions` (alpha-matte Avatar 6 foreground over bold HTML type), and `carousel_1080x1350` (7-slide auto-fit LinkedIn/IG PNGs).
- **3-Layer FFmpeg Audio Mix Spec:**
  - **Voiceover (HeyGen PVC):** `-14 LUFS` (always sits on top)
  - **Micro SFX (paper rustle, marker stroke, pin click, soft whoosh):** `-22 to -26 dB` (nudges eye movement without competing with narration)
  - **Royalty-Free Music Bed (YouTube Audio Library / Google Lyria ONLY — never commercial YouTube Music):** `-28 to -32 dB` with FFmpeg `sidechaincompress` ducking under speech
- **AI B-Roll, Cutouts, Thumbnails & Research:** **Google AI Ultra** (Gemini API, NotebookLM, **Google Flow/Veo** for 20–25% cinematic B-roll, **Nano Banana / Whisk** for 3 A/B thumbnail artworks & editorial cutouts, 30 TB Google Drive) + optional Adobe CC polish.
- **Cloud Execution:** Google Cloud Run Free Tier or GitHub Actions (~$0–$3/mo, zero laptop babysitting).
- **Multi-Platform Publisher:** Self-hosted **Postiz** (or official OAuth APIs) for **YouTube (16:9 + Shorts), LinkedIn, Facebook, X, Instagram (Reels)**.
- **Blog, Lead-Magnet & Course Web Stack:** **Astro (`astro.build`)** on **Cloudflare Pages (\$0/mo)** — Git-committed MDX content collections (`src/content/blog/`), 0 KB JS default, 100/100 mobile speed, `MedicalWebPage`/`FAQPage` JSON-LD E-E-A-T/AEO/GEO schema.
- **CRM & Monetization Stack (\$0/mo Core):** **NamBox Core** (`records` + `record_relations` + `MyBox → LifeMap`) + **Listmonk** (newsletters & drip sequences) + **Cal.com** (discovery call booking) + **Razorpay / Zoho Billing** (checkout & GST invoicing).
- **Topic Kanban & Free Outlier Engine:** Existing Google Sheet imported once into **Notion Kanban** (thin Notion API/MCP adapter) + free **YouTube Data API v3** Outlier Scanner (`views / channel_median_views ≥ 3×`) + Google Trends (no paid VidIQ/1of10 required to launch).

---

## 3. Cloud Folder & Archive Structure

```text
NamBox/Creator/
├── 00_brand_identity/
│   ├── brand_guide.json            # Themes (vox_paper / magnates_dark), fonts, tone, disclaimers
│   ├── avatar_config.json          # HeyGen Avatar 6 ID, Voice Clone ID, 35–40% target, credit caps
│   ├── affiliate_catalog.json      # Pre-approved affiliate products, keywords, URLs, disclosures
│   ├── logos/
│   ├── intro_outro/
│   └── sfx_and_music/              # Royalty-free YouTube Audio Library / Lyria beds + micro SFX
├── 01_inbox_ideas/                 # Drop a 2-line idea / voice note OR sync from Notion Kanban
├── 02_active_episodes/
│   └── EP###_<slug>/
│       ├── 01_script_and_storyboard.docx   # Metadata, 3 A/B Titles, Script, Citations, Affiliates, 8-Col Table
│       ├── storyboard.json         # Machine-readable mirror
│       ├── 02_raw_assets/
│       │   ├── images/
│       │   ├── videos/
│       │   └── audio/
│       ├── 03_vox_scenes/          # HyperFrames HTML/GSAP scenes + 1080x1350 carousel slides
│       ├── 04_final_exports/
│       │   ├── youtube_16x9.mp4
│       │   ├── thumbnail_a.png / thumbnail_b.png / thumbnail_c.png
│       │   ├── captions.srt
│       │   ├── shorts_9x16_01.mp4 / shorts_9x16_02.mp4
│       │   ├── carousel_slide_01.png .. 07.png
│       │   ├── blog_post.mdx       # Astro MDX SEO/GEO payload (committed via GitHub API)
│       │   └── social_posts.json
│       └── publish_manifest.json   # Live URLs, post IDs, timestamps
└── 99_archive/
    └── 2027/
        └── EP###_<slug>/           # Auto-moved once all target platforms confirm receipts
```

---

## 4. End-to-End 13-Stage Master Action SOP (Minimal Intervention)

0. **Brand & Client Onboarding:** 10-question interview → `brand_guide.json`, `avatar_config.json`, `affiliate_catalog.json`, rate card, & isolated workspace.
1. **Raw Idea & Outlier Intake:** Voice note / `01_inbox_ideas/` OR weekly YouTube Data API v3 Outlier Engine → Notion Kanban (`Backlog` / `Hot Now`).
2. **Polish & 3-Variant A/B Packaging:** Drag Notion card to `Ready to Script` → generates 3 Title/Thumbnail variants for YouTube Test & Compare + pillar/course-module mapping.
3. **Verified Research:** Fetches primary sources into source store → fail-closed code citation check (Decisions 45–47).
4. **Script, Storyboard & Affiliate Match (Gate #1 — 2-Min Phone Approval):** Outputs `01_script_and_storyboard.docx` + `storyboard.json` + matched `affiliate_placements[]` + `contains_synthetic_media` (ASCI SGI) + HeyGen credit estimate → NamBox Proposal Card (`Do it!`).
5. **Cloud Footage & Motion Assets:** HeyGen Avatar 6 (credit-capped) + Google Flow/Veo B-roll + HyperFrames (`hyperframes check` → Pixel Village & Moonshot-inspired templates + 1080×1350 carousels) + royalty-free audio bed.
6. **Assembly & Multi-Format Pack (Gate #2 — 2-Min Phone Preview):** FFmpeg 3-layer audio mix + 16:9 Master + 9:16 kinetic/behind-the-person Shorts/Reels + 7-slide carousel + Astro `.mdx` blog payload + `social_posts.json`.
7. **Multi-Platform Publish, Astro Blog Syndication & Auto-Archive:** Postiz / Official OAuth APIs (with YouTube `containsSyntheticMedia` + ASCI/FTC tags) + GitHub commit to Astro `src/content/blog/` (auto-deployed on Cloudflare Pages) → `publish_manifest.json` → auto-archive to `99_archive/2027/`.
8. **Comment-to-DM Lead Capture:** Official Meta/YouTube keyword triggers (`"AI"`, `"GUIDE"`, `"TAX"`, `"BOOK"`) → DM lead magnet + opt-in into NamBox CRM + Listmonk drip.
9. **Unified Engagement & Email Triage:** Comments + DMs + Emails classified in NamBox Inbox (Spam → Bin, FAQ → Snippet draft, Hot Lead → Cal.com booking link, Brand Deal → Deal Card) — 3-min daily batch approval.
10. **Lead → Agency Client Conversion:** Discovery booking → custom 30-sec HyperFrames audit reel + fixed-rule pricing proposal (Decision 31) + Razorpay/Zoho invoice draft.
11. **Affiliate, Course, Book & Digital Product Sales:** Every YouTube Playlist maps 1:1 to a Course Curriculum & Book TOC (8–12 modules) → Listmonk nurture → Paid PDFs/Skills (₹299–₹4,999) → Flagship Courses on Astro + Razorpay/Zoho (₹9,999–₹49,999) → Amazon KDP/Pothi Books.
12. **Brand Collab Review & Outbound Outreach:** Inbound Deal Card checks rate card & flags perpetual AI-likeness clauses; weekly outbound pitches to local hospitals/clinics/healthtech brands queued in Outbox.
13. **Analytics → Strategy Iteration Loop:** 48h & 7d YouTube Analytics / Meta / LinkedIn / Astro analytics scorecard updates hook/theme weights and promotes winning topics in Notion `topic_bank`.

---

## 5. Six Vertical Goal Blocks (`V2-14` Sized)

### Block 1 — Brand Scaffold, Script/Storyboard `.docx` & `storyboard.json`, Citation Verifier, Affiliate Matcher, A/B Packaging, ASCI SGI & Phone Approval Card *(PR #215)*
- **Scope:** `server/src/creator/` (`types.ts`, `scaffold.ts`, `citations.ts`, `affiliates.ts`, `storyboard.ts`, `docx.ts`, `service.ts`, `routes.ts`, `creator.test.ts`), `web/` Proposal Card (`Approvals.tsx`), `Outbox.tsx`, `Today.tsx`, `formatTime.ts`, `contract.ts`, `actions.ts`, `ServerApi.ts`.

### Block 2 — Cloud Production Worker (HeyGen Avatar 6 + HyperFrames Pixel Village/Moonshot Templates + FFmpeg 3-Layer Stitcher)
- **Scope:** Isolated `creator-worker/` (Cloud Run Job / GitHub Actions), triggered *only* on approved `creator.approve_production` with verified `action_hash`.
- **Key Features:** HeyGen Avatar 6 API client with credit reservation guard & alpha-matte option; modular HyperFrames templates (including Moonshot-inspired `paper_hook`, `marginalia`, `big_figure`, `riso_schematic`, `behind_person_captions`, `carousel_1080x1350`) + `vox_paper`/`magnates_dark` themes + 35mm grain + `hyperframes check` gate; FFmpeg 3-layer audio mixer outputting 16:9 Master, 9:16 Shorts, and 1080×1350 carousel PNGs; emits Block 3 `creator.publish_episode` proposal (Approval Gate #2).

### Block 3 — Multi-Platform Publisher (Postiz / Official APIs), Astro (`astro.build`) MDX Syndication & Auto-Archive
- **Scope:** Official OAuth / Postiz adapter for YouTube (`containsSyntheticMedia` flag), LinkedIn, Facebook, X, Instagram Reels + Astro `.mdx` GitHub API publisher (`MedicalWebPage`/`FAQPage` JSON-LD + embedded video + affiliate box, Cloudflare Pages deploy) + ASCI/FTC & SGI publish gate + `publish_manifest.json` + auto-move to `99_archive/2027/`.

### Block 4 — Notion Kanban Adapter, Free YouTube API Outlier Engine & Weekly Analytics Scorecard
- **Scope:** Thin Notion REST API / MCP adapter syncing `Backlog → Ready to Script → Awaiting Approval → Rendering → Scheduled → Published & Archived`; weekly YouTube Data API v3 Outlier Scanner (`views / channel_median_views`) + Google Trends; 48h/7d YouTube Analytics & cross-platform scorecard feeding winning hooks/topics back into Notion.

### Block 5 — Engagement, Comment-to-DM Lead Capture, NamBox+Listmonk CRM & Affiliate/Brand-Deal Engine
- **Scope:** Official Meta/YouTube Comment-to-DM keyword flows (`"AI"`, `"GUIDE"`, `"TAX"`, `"BOOK"`); NamBox canonical CRM records (`contact` / `deal`) + Listmonk REST API drip triggers + Cal.com booking; unified engagement triage in NamBox Inbox; Brand Deal Proposal Analyzer (rate-card + AI-likeness red-flag checker) + weekly outbound agency pitch drafts in Outbox.

### Block 6 — Playlist → Book / Course / Digital Product Compiler & Multi-Client Agency Onboarding
- **Scope:** Compiles 8–12 canonical Markdown playlist episodes + citations + diagrams into Amazon KDP/Pothi EPUB/PDF books, paid PDF guides, sellable AI skill packs, and Astro course/sales pages with Razorpay/Zoho checkout; 10-question Client Onboarding Interview generating isolated agency client workspaces.
