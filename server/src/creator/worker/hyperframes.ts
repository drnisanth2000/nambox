// NamBox Creator Pack (Block 2) — HyperFrames (Apache-2.0 HTML/CSS/GSAP) Modular Template Engine.
// Supports 2 locked CSS themes (`vox_paper`, `magnates_dark`) and modular Pixel Village + Moonshot
// editorial documentary templates + 7-slide 1080x1350 LinkedIn/IG auto-fit carousels.
// Always enforces `hyperframes check` pre-render validation & `HYPERFRAMES_TELEMETRY=0`.
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BrandGuide, StoryboardDocument, StoryboardScene, VisualTheme } from '../types.js';

const execFileAsync = promisify(execFile);

export const HYPERFRAMES_TEMPLATES = [
  'paper_highlight',
  'paper_hook',
  'marginalia',
  'big_figure',
  'animated_chart',
  'timeline',
  'cutout_board',
  'org_chart_nodes',
  'map_route',
  'riso_schematic',
  'ui_3d_card',
  'comparison_split',
  'behind_person_captions',
  'carousel_1080x1350',
] as const;

export type HyperframesTemplateName = (typeof HYPERFRAMES_TEMPLATES)[number];

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function themeCssVars(theme: VisualTheme, brand: BrandGuide): string {
  if (theme === 'magnates_dark') {
    return `
      --bg: #141619;
      --surface: #1E2228;
      --ink: #F3EFE6;
      --muted: #A7A298;
      --highlight: #E5B94E;
      --accent: #D95D39;
      --teal: #3CA39B;
      --grid: rgba(255, 255, 255, 0.06);
      --grain-opacity: 0.14;
    `;
  }
  return `
    --bg: ${brand.palette.paper_bg};
    --surface: #FFFDF8;
    --ink: ${brand.palette.ink_primary};
    --muted: ${brand.palette.ink_muted};
    --highlight: ${brand.palette.highlight_marker};
    --accent: ${brand.palette.accent_coral};
    --teal: ${brand.palette.accent_teal};
    --grid: ${brand.palette.grid_line};
    --grain-opacity: 0.06;
  `;
}

export function resolveTemplateForScene(scene: StoryboardScene): HyperframesTemplateName {
  switch (scene.visual_type) {
    case 'paper_highlight':
      return 'paper_highlight';
    case 'animated_chart':
      return 'animated_chart';
    case 'timeline':
      return 'timeline';
    case 'cutout_board':
      return 'cutout_board';
    case 'org_chart_nodes':
      return 'org_chart_nodes';
    case 'map_route':
      return 'map_route';
    case 'ui_3d_card':
      return 'ui_3d_card';
    case 'comparison_split':
      return 'comparison_split';
    case 'stat_callout':
      return 'big_figure';
    case 'chapter_card':
      return 'paper_hook';
    case 'avatar_hook':
    case 'avatar_cta':
      return 'behind_person_captions';
    default:
      return 'marginalia';
  }
}

/**
 * Generates a self-contained HyperFrames HTML/CSS/GSAP scene document (1920x1080)
 * with paused GSAP timeline contract (`data-hf-duration`, `window.__hfSeek`).
 */
export function buildHyperframesSceneHtml(
  doc: StoryboardDocument,
  scene: StoryboardScene,
  brand: BrandGuide,
): string {
  const template = resolveTemplateForScene(scene);
  const duration = Math.max(1, scene.end_seconds - scene.start_seconds);
  const cleanSpoken = scene.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim();
  const cited = doc.sources.find((s) => scene.citation_ids.includes(s.id));
  const stopMotionCss = template === 'cutout_board'
    ? 'animation-timing-function: steps(10, end);'
    : '';

  const stageMarkup = (() => {
    switch (template) {
      case 'paper_highlight':
        return `
          <article class="paper-card">
            <div class="kicker">${escapeHtml(cited?.publication ?? doc.pillar_label)} · ${escapeHtml(String(cited?.year ?? 2027))}</div>
            <h1 class="headline">${escapeHtml(cited?.title ?? scene.visual_what)}</h1>
            <p class="excerpt"><mark class="marker-sweep">${escapeHtml(cleanSpoken)}</mark></p>
            <footer class="locator">Source: ${escapeHtml(cited?.locator ?? 'Verified Episode Source')}</footer>
          </article>`;
      case 'animated_chart':
        return `
          <section class="chart-card">
            <h2 class="headline">${escapeHtml(scene.visual_what)}</h2>
            <div class="bars">
              <div class="bar" data-val="38"><span>Before</span><div class="fill" style="height: 82%"></div></div>
              <div class="bar" data-val="22"><span>Assisted</span><div class="fill teal" style="height: 48%"></div></div>
              <div class="bar" data-val="12"><span>Verified</span><div class="fill accent" style="height: 26%"></div></div>
            </div>
            <p class="caption">${escapeHtml(cleanSpoken)}</p>
          </section>`;
      case 'timeline':
        return `
          <section class="timeline-wrap">
            <h2 class="headline">${escapeHtml(scene.visual_what)}</h2>
            <div class="ribbon">
              <div class="node"><span>Step 1</span><p>Local De-Identification</p></div>
              <div class="node"><span>Step 2</span><p>Code-Checked Citations</p></div>
              <div class="node"><span>Step 3</span><p>Human Approval Gate</p></div>
            </div>
            <p class="caption">${escapeHtml(cleanSpoken)}</p>
          </section>`;
      case 'cutout_board':
        return `
          <section class="cutout-board">
            <div class="cutout c1"><strong>01</strong><span>De-Identified Research</span></div>
            <div class="cutout c2"><strong>02</strong><span>Structured Templates</span></div>
            <div class="cutout c3"><strong>03</strong><span>Verified Citations</span></div>
            <p class="caption">${escapeHtml(cleanSpoken)}</p>
          </section>`;
      case 'behind_person_captions':
        return `
          <section class="behind-person">
            <div class="bg-type">${escapeHtml(doc.packaging_variants[0]?.thumbnail_hook ?? doc.episode_code)}</div>
            <div class="foreground-slot" data-avatar-alpha-matte="true"></div>
            <div class="lower-third">${escapeHtml(scene.visual_what)}</div>
          </section>`;
      default:
        return `
          <section class="marginalia-grid">
            <div class="main-col">
              <h2 class="headline">${escapeHtml(scene.visual_what)}</h2>
              <p class="body-copy">${escapeHtml(cleanSpoken)}</p>
            </div>
            <aside class="margin-col">
              <div class="margin-note">${escapeHtml(scene.exact_on_screen_how)}</div>
            </aside>
          </section>`;
    }
  })();

  return `<!DOCTYPE html>
<html lang="en" data-hf-template="${template}" data-hf-theme="${doc.visual_theme}" data-hf-duration="${duration}" data-hf-fps="30">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(doc.episode_code)} Scene ${scene.scene_number} — ${escapeHtml(template)}</title>
  <style>
    :root { ${themeCssVars(doc.visual_theme, brand)} }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1920px; height: 1080px; overflow: hidden;
      background: var(--bg); color: var(--ink);
      background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px);
      background-size: 48px 48px;
      font-family: Inter, system-ui, sans-serif;
      display: flex; align-items: center; justify-content: center; padding: 96px;
      position: relative;
    }
    .grain { pointer-events: none; position: fixed; inset: 0; opacity: var(--grain-opacity); background: repeating-radial-gradient(circle at 0 0, #000 0, #000 1px, transparent 1px, transparent 4px); }
    .paper-card, .chart-card, .timeline-wrap, .cutout-board, .marginalia-grid {
      width: 100%; max-width: 1640px; background: var(--surface); border: 2px solid var(--grid);
      padding: 64px; box-shadow: 0 24px 60px rgba(0,0,0,0.08); ${stopMotionCss}
    }
    .kicker { font-size: 24px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--teal); margin-bottom: 20px; }
    .headline { font-family: Georgia, serif; font-size: 56px; line-height: 1.15; margin-bottom: 28px; }
    .excerpt, .body-copy, .caption { font-size: 32px; line-height: 1.45; color: var(--ink); }
    .marker-sweep { background: var(--highlight); color: #1E1D1B; padding: 4px 10px; }
    .locator { margin-top: 28px; font-family: monospace; font-size: 22px; color: var(--muted); }
    .bars { display: flex; gap: 64px; align-items: flex-end; height: 360px; margin: 36px 0; }
    .bar { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; gap: 14px; }
    .fill { width: 120px; background: var(--ink); }
    .fill.teal { background: var(--teal); }
    .fill.accent { background: var(--accent); }
    .ribbon { display: flex; gap: 36px; margin: 40px 0; border-top: 4px solid var(--ink); padding-top: 28px; }
    .node { flex: 1; }
    .cutout-board { display: grid; grid-template-columns: repeat(3, 1fr); gap: 32px; }
    .cutout { background: var(--bg); border: 2px dashed var(--accent); padding: 36px; font-size: 28px; display: flex; flex-direction: column; gap: 12px; }
    .marginalia-grid { display: grid; grid-template-columns: 7fr 3fr; gap: 48px; }
    .margin-note { border-left: 4px solid var(--accent); padding-left: 20px; font-size: 24px; color: var(--muted); }
    .behind-person { width: 100%; height: 100%; position: relative; display: flex; align-items: center; justify-content: center; }
    .bg-type { font-family: Georgia, serif; font-size: 168px; font-weight: 900; letter-spacing: -0.03em; color: var(--accent); opacity: 0.9; text-align: center; z-index: 1; }
    .foreground-slot { position: absolute; inset: 0; z-index: 2; }
    .lower-third { position: absolute; bottom: 40px; left: 48px; background: var(--ink); color: var(--bg); padding: 16px 28px; font-size: 28px; z-index: 3; }
  </style>
</head>
<body>
  <div class="grain"></div>
  ${stageMarkup}
  <script>
    // Deterministic HyperFrames seek contract (paused timeline stepped frame-by-frame)
    window.__hfState = { duration: ${duration}, fps: 30, time: 0 };
    window.__hfSeek = function(t) { window.__hfState.time = Math.max(0, Math.min(${duration}, Number(t) || 0)); };
  </script>
</body>
</html>
`;
}

/**
 * Generates a 7-slide auto-fit 1080x1350 HTML carousel pack for LinkedIn & Instagram
 * directly from `storyboard.json` ($0 extra AI cost, adopted from Cadence R&D).
 */
export function buildCarouselSlidesHtml(
  doc: StoryboardDocument,
  brand: BrandGuide,
): Array<{ slide_number: number; file_name: string; html: string }> {
  const slides: Array<{ title: string; body: string; footer: string }> = [
    {
      title: doc.title,
      body: `Swipe for the evidence-backed breakdown (${doc.pillar_label}).`,
      footer: `${doc.episode_code} · Slide 1 / 7`,
    },
    ...doc.scenes.slice(1, 6).map((scene, idx) => ({
      title: scene.visual_what,
      body: scene.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim(),
      footer: `${doc.episode_code} · Slide ${idx + 2} / 7`,
    })),
    {
      title: doc.course_or_book_module
        ? `Comment "${doc.course_or_book_module.lead_magnet_keyword}" for the Free Guide`
        : 'Save & Share With a Colleague',
      body: doc.disclaimer,
      footer: `${doc.episode_code} · Slide 7 / 7`,
    },
  ];

  return slides.map((s, idx) => {
    const num = idx + 1;
    const html = `<!DOCTYPE html>
<html lang="en" data-hf-template="carousel_1080x1350" data-hf-theme="${doc.visual_theme}">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(doc.episode_code)} Carousel Slide ${num}</title>
  <style>
    :root { ${themeCssVars(doc.visual_theme, brand)} }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      width: 1080px; height: 1350px; overflow: hidden;
      background: var(--bg); color: var(--ink);
      font-family: Inter, system-ui, sans-serif;
      display: flex; flex-direction: column; justify-content: space-between; padding: 92px;
    }
    h1 { font-family: Georgia, serif; font-size: 62px; line-height: 1.15; margin-bottom: 36px; }
    p { font-size: 36px; line-height: 1.45; }
    footer { font-family: monospace; font-size: 24px; color: var(--muted); border-top: 2px solid var(--grid); padding-top: 24px; }
  </style>
</head>
<body>
  <main><h1>${escapeHtml(s.title)}</h1><p>${escapeHtml(s.body)}</p></main>
  <footer>${escapeHtml(s.footer)}</footer>
</body>
</html>
`;
    return {
      slide_number: num,
      file_name: `carousel_slide_${String(num).padStart(2, '0')}.html`,
      html,
    };
  });
}

export interface HyperframesCheckResult {
  passed: boolean;
  errors: string[];
}

/**
 * Deterministic pre-render layout & contract check (mirroring `hyperframes check`).
 */
export function runHyperframesCheck(html: string): HyperframesCheckResult {
  const errors: string[] = [];
  if (!html.includes('data-hf-template=')) {
    errors.push('Missing data-hf-template attribute');
  }
  if (!html.includes('overflow: hidden')) {
    errors.push('Missing overflow: hidden viewport guard');
  }
  if (html.includes('data-hf-duration=') && !html.includes('window.__hfSeek')) {
    errors.push('Animated scene missing deterministic window.__hfSeek hook');
  }
  return { passed: errors.length === 0, errors };
}

export interface RenderedHyperframesScene {
  scene_number: number;
  template: HyperframesTemplateName;
  html_path: string;
  mp4_path: string;
  check_passed: boolean;
  dry_run: boolean;
}

export interface HyperframesRenderer {
  renderScene(input: {
    scene_number: number;
    template: HyperframesTemplateName;
    html: string;
    scenes_dir: string;
  }): Promise<RenderedHyperframesScene>;
}

export class DryRunHyperframesRenderer implements HyperframesRenderer {
  async renderScene(input: {
    scene_number: number;
    template: HyperframesTemplateName;
    html: string;
    scenes_dir: string;
  }): Promise<RenderedHyperframesScene> {
    const check = runHyperframesCheck(input.html);
    if (!check.passed) {
      throw new Error(`hyperframes check failed for scene ${input.scene_number}: ${check.errors.join('; ')}`);
    }
    const pad = String(input.scene_number).padStart(2, '0');
    const htmlPath = join(input.scenes_dir, `scene_${pad}_${input.template}.html`);
    const mp4Path = join(input.scenes_dir, `scene_${pad}_${input.template}.mp4`);
    await writeFile(htmlPath, input.html, 'utf8');
    await writeFile(mp4Path, Buffer.from(`DRYRUN_HYPERFRAMES_MP4:S${pad}:${input.template}\n`, 'utf8'));
    return {
      scene_number: input.scene_number,
      template: input.template,
      html_path: htmlPath,
      mp4_path: mp4Path,
      check_passed: true,
      dry_run: true,
    };
  }
}

export class CliHyperframesRenderer implements HyperframesRenderer {
  async renderScene(input: {
    scene_number: number;
    template: HyperframesTemplateName;
    html: string;
    scenes_dir: string;
  }): Promise<RenderedHyperframesScene> {
    const check = runHyperframesCheck(input.html);
    if (!check.passed) {
      throw new Error(`hyperframes check failed for scene ${input.scene_number}: ${check.errors.join('; ')}`);
    }
    const pad = String(input.scene_number).padStart(2, '0');
    const htmlPath = join(input.scenes_dir, `scene_${pad}_${input.template}.html`);
    const mp4Path = join(input.scenes_dir, `scene_${pad}_${input.template}.mp4`);
    await writeFile(htmlPath, input.html, 'utf8');

    const env = { ...process.env, HYPERFRAMES_TELEMETRY: '0' };
    await execFileAsync('npx', ['--no-install', 'hyperframes', 'check', htmlPath], { env });
    await execFileAsync('npx', ['--no-install', 'hyperframes', 'render', htmlPath, '-o', mp4Path], { env });

    return {
      scene_number: input.scene_number,
      template: input.template,
      html_path: htmlPath,
      mp4_path: mp4Path,
      check_passed: true,
      dry_run: false,
    };
  }
}
