// NamBox Creator Pack (Block 7B) — Unified Creator Studio screen (/creator).
// Combines 6-Tile Home, Needs-You Strip, Campaign Deliverables + Scene Inspector,
// 10-Step Interactive Living Story Stepper, and 3-Box Engagement Triage Cards.
import { useEffect, useState } from 'react'
import { Icon } from '../../app/icons'
import { CampaignDeliverablesCard } from './CampaignDeliverablesCard'
import { ContentStudioHome } from './ContentStudioHome'
import { EngagementResponseCard } from './EngagementResponseCard'
import { EpisodePipelineStepper } from './EpisodePipelineStepper'
import {
  CREATOR_TILES,
  isHumanOnlyEscalation,
  SYNTHETIC_CAMPAIGN,
  SYNTHETIC_ENGAGEMENT_ITEMS,
  SYNTHETIC_NEEDS_YOU,
  SYNTHETIC_PIPELINE_STEPS,
  type CampaignDeliverable,
  type ContentCampaign,
  type CreatorTileId,
  type EngagementItem,
  type PipelineStep,
} from './types'
import css from './CreatorStudio.module.css'

export interface CreatorStudioProps {
  initialTile?: CreatorTileId
}

export function CreatorStudio({ initialTile = 'production' }: CreatorStudioProps) {
  const [activeTile, setActiveTile] = useState<CreatorTileId>(initialTile)
  const [showMobileStepper, setShowMobileStepper] = useState(false)

  useEffect(() => {
    setActiveTile(initialTile)
  }, [initialTile])

  const [campaign, setCampaign] = useState<ContentCampaign>(() => ({
    ...SYNTHETIC_CAMPAIGN,
    deliverables: SYNTHETIC_CAMPAIGN.deliverables.map((d) => ({ ...d })),
  }))
  const [selectedDeliverableId, setSelectedDeliverableId] = useState<string>(
    SYNTHETIC_CAMPAIGN.deliverables[0]?.id ?? '',
  )
  const [steps, setSteps] = useState<PipelineStep[]>(() =>
    SYNTHETIC_PIPELINE_STEPS.map((s) => ({ ...s })),
  )
  const [productized, setProductized] = useState(false)
  const [engagementItems, setEngagementItems] = useState<EngagementItem[]>(() =>
    SYNTHETIC_ENGAGEMENT_ITEMS.map((e) => ({ ...e })),
  )

  function handleRegenerateDeliverable(id: string) {
    setCampaign((prev) => ({
      ...prev,
      deliverables: prev.deliverables.map((d) =>
        d.id === id
          ? { ...d, status: 'in_production', version: d.version + 1 }
          : d,
      ),
    }))
  }

  function handleMarkReadyForReview(id: string) {
    setCampaign((prev) => ({
      ...prev,
      deliverables: prev.deliverables.map((d) =>
        d.id === id && d.status === 'in_production'
          ? { ...d, status: 'ready_for_review' }
          : d,
      ),
    }))
  }

  function handleApproveDeliverable(id: string) {
    setCampaign((prev) => ({
      ...prev,
      deliverables: prev.deliverables.map((d) =>
        d.id === id && d.status === 'ready_for_review' ? { ...d, status: 'approved' } : d,
      ),
    }))
  }

  function handleUpdateDeliverable(
    id: string,
    patch: Partial<Pick<CampaignDeliverable, 'aspectRatio' | 'captionsEnabled'>>,
  ) {
    setCampaign((prev) => ({
      ...prev,
      deliverables: prev.deliverables.map((d) => {
        if (d.id !== id) return d
        const needsReapproval =
          d.status === 'approved' || d.status === 'scheduled' || d.status === 'published'
        return {
          ...d,
          ...patch,
          ...(needsReapproval ? { status: 'ready_for_review' as const, version: d.version + 1 } : {}),
        }
      }),
    }))
  }

  function handleApproveGate(stepNumber: number) {
    setSteps((prev) => {
      const next = prev.map((s) => ({ ...s }))
      let advancing = false
      for (const s of next) {
        if (s.stepNumber === stepNumber) {
          s.status = 'auto_done'
          s.shortStatus = 'Approved by owner'
          advancing = true
          continue
        }
        if (advancing && s.status === 'queued') {
          if (s.requiresHumanGate) {
            s.status = 'human_gate'
            break
          }
          s.status = 'auto_done'
        }
      }
      return next
    })
  }

  function handleApproveEngagementSend(id: string, replyText: string) {
    setEngagementItems((prev) =>
      prev.map((item) =>
        item.id === id && !isHumanOnlyEscalation(item)
          ? { ...item, suggestedReply: replyText, status: 'approved_sent' }
          : item,
      ),
    )
  }

  function handleAcknowledgeEscalation(id: string) {
    setEngagementItems((prev) =>
      prev.map((item) =>
        item.id === id ? { ...item, status: 'escalated_manual' } : item,
      ),
    )
  }

  const pendingNeedsYou = SYNTHETIC_NEEDS_YOU.filter((n) => {
    if (n.id === 'gate_clinical_esc') {
      return engagementItems.some((e) => e.id === 'eng_clinical_1' && e.status === 'pending')
    }
    if (n.id === 'gate_lead_reply') {
      return engagementItems.some((e) => e.id === 'eng_lead_2' && e.status === 'pending')
    }
    if (n.id === 'gate_ep001_brief') {
      return steps.some((s) => s.stepNumber === 5 && s.status === 'human_gate')
    }
    return true
  })

  return (
    <div className={css.shell} data-testid="creator-studio-screen">
      <header className={css.header}>
        <div className={css.headerTitleGroup}>
          <div className={css.titleRow}>
            <Icon name="sparkle" size={18} />
            <h1 className={css.title}>Creator Studio</h1>
            <span className={`${css.pill} ${css.pillGreen}`}>Nothing leaves without you</span>
          </div>
          <p className={css.subtitle}>
            6-module Content Operating System · 10-step guided pipeline · zero-PHI clinical guardrails
          </p>
        </div>

        <nav className={css.navStrip} aria-label="Creator Studio sections">
          {CREATOR_TILES.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`${css.navBtn} ${activeTile === t.id ? css.navBtnActive : ''}`}
              onClick={() => setActiveTile(t.id)}
            >
              <span>{t.number}</span>
              <span>{t.title}</span>
            </button>
          ))}
          <button
            type="button"
            className={`${css.navBtn} ${css.mobileStepperToggle}`}
            data-testid="mobile-stepper-toggle"
            aria-expanded={showMobileStepper}
            onClick={() => setShowMobileStepper((v) => !v)}
          >
            <Icon name="layers" size={13} />
            {showMobileStepper ? 'Hide 10-Step Guide' : 'Show 10-Step Guide'}
          </button>
        </nav>
      </header>

      <div className={css.bodyGrid}>
        <div className={css.mainColumn}>
          <ContentStudioHome
            activeTile={activeTile}
            needsYouItems={pendingNeedsYou}
            onSelectTile={setActiveTile}
          />

          {activeTile === 'engagement' ? (
            <section className={css.engagementStack} aria-label="Unified engagement inbox">
              {engagementItems.map((item) => (
                <EngagementResponseCard
                  key={item.id}
                  item={item}
                  onApproveSend={handleApproveEngagementSend}
                  onAcknowledgeEscalation={handleAcknowledgeEscalation}
                />
              ))}
            </section>
          ) : activeTile === 'intelligence' ? (
            <section className={css.card} aria-label="Content and audience intelligence">
              <div className={css.cardHeader}>
                <h2 className={css.cardTitle}>06. Intelligence &amp; AI Learning Loop</h2>
                <span className={`${css.pill} ${css.pillGreen}`}>24h Response SLA Met</span>
              </div>
              <p className={css.muted}>
                Per-post averages across published episodes (synthetic preview):
              </p>
              <div className={css.tileGrid}>
                <div className={css.inspectorBox}>
                  <strong>Best Pillar</strong>
                  <span className={css.muted}>AI in Healthcare (7.8% CTR · 74% 3s hold)</span>
                </div>
                <div className={css.inspectorBox}>
                  <strong>Best Posting Window</strong>
                  <span className={css.muted}>19:00 IST · 4:5 Carousel most saved</span>
                </div>
                <div className={css.inspectorBox}>
                  <strong>FAQ Cluster Follow-Up</strong>
                  <span className={css.muted}>
                    3+ viewers asked how to de-identify clinical notes -&gt; follow-up Short proposed
                  </span>
                </div>
              </div>
            </section>
          ) : (
            <CampaignDeliverablesCard
              campaign={campaign}
              selectedDeliverableId={selectedDeliverableId}
              onSelectDeliverable={setSelectedDeliverableId}
              onRegenerateDeliverable={handleRegenerateDeliverable}
              onMarkReadyForReview={handleMarkReadyForReview}
              onApproveDeliverable={handleApproveDeliverable}
              onUpdateDeliverable={handleUpdateDeliverable}
            />
          )}
        </div>

        <div
          className={`${css.stepperWrap} ${showMobileStepper ? css.stepperWrapOpen : ''}`}
          data-testid="stepper-wrapper"
        >
          <EpisodePipelineStepper
            episodeCode={campaign.episodeCode}
            steps={steps}
            onApproveGate={handleApproveGate}
            onProductize={() => setProductized(true)}
            productized={productized}
          />
        </div>
      </div>
    </div>
  )
}
