// NamBox Creator Pack (Block 7B) — One-Idea -> Multiple Deliverables Campaign Card + Lightweight Scene Inspector.
import { Icon } from '../../app/icons'
import type {
  AspectRatioOption,
  CampaignDeliverable,
  ContentCampaign,
  DeliverableStatus,
} from './types'
import css from './CreatorStudio.module.css'

const STATUS_STYLE: Record<DeliverableStatus, { label: string; cls: string | undefined }> = {
  draft: { label: 'Draft', cls: css.pillPurple },
  in_production: { label: 'In Production', cls: css.pillAmber },
  ready_for_review: { label: 'Ready for Review', cls: css.pillBlue },
  approved: { label: 'Approved', cls: css.pillGreen },
  scheduled: { label: 'Scheduled', cls: css.pillGreen },
  published: { label: 'Published', cls: css.pillGreen },
  manual_publish_ready: { label: 'Manual Publish Ready', cls: css.pillAmber },
}

const ASPECT_OPTIONS: readonly AspectRatioOption[] = ['16:9', '9:16', '4:5', '1:1']

export interface CampaignDeliverablesCardProps {
  campaign: ContentCampaign
  selectedDeliverableId: string
  onSelectDeliverable: (id: string) => void
  onRegenerateDeliverable: (id: string) => void
  onMarkReadyForReview: (id: string) => void
  onApproveDeliverable: (id: string) => void
  onUpdateDeliverable: (
    id: string,
    patch: Partial<Pick<CampaignDeliverable, 'aspectRatio' | 'captionsEnabled'>>,
  ) => void
}

export function CampaignDeliverablesCard({
  campaign,
  selectedDeliverableId,
  onSelectDeliverable,
  onRegenerateDeliverable,
  onMarkReadyForReview,
  onApproveDeliverable,
  onUpdateDeliverable,
}: CampaignDeliverablesCardProps) {
  const selected =
    campaign.deliverables.find((d) => d.id === selectedDeliverableId)
    ?? campaign.deliverables[0]
    ?? null

  return (
    <section className={css.card} aria-label="Content campaign deliverables">
      <div className={css.cardHeader}>
        <div>
          <div className={css.titleRow}>
            <span className={`${css.pill} ${css.pillBlue}`}>{campaign.episodeCode}</span>
            <span className={`${css.pill} ${css.pillPurple}`}>{campaign.pillar}</span>
            <span className={`${css.pill} ${css.pillGreen}`}>
              {campaign.verifiedCitationsCount} citations verified
            </span>
          </div>
          <h2 className={css.cardTitle} style={{ marginTop: 6 }}>
            {campaign.title}
          </h2>
        </div>
        <span
          className={`${css.pill} ${campaign.dmTriggerArmed ? css.pillGreen : css.pillRed}`}
        >
          {campaign.dmTriggerArmed
            ? `DM "${campaign.dmKeyword}" armed`
            : `DM "${campaign.dmKeyword}" NOT armed`}
        </span>
      </div>

      <p className={css.muted}>{campaign.masterBrief}</p>

      <div className={css.deliverableList}>
        {campaign.deliverables.map((item) => {
          const st = STATUS_STYLE[item.status]
          const isSelected = selected?.id === item.id
          return (
            <div
              key={item.id}
              className={`${css.deliverableRow} ${isSelected ? css.deliverableRowSelected : ''}`}
              data-testid={`deliverable-row-${item.id}`}
            >
              <button
                type="button"
                className={css.deliverableMain}
                onClick={() => onSelectDeliverable(item.id)}
              >
                <strong style={{ fontSize: 13 }}>{item.label}</strong>
                <span className={css.muted}>
                  {item.platform} · {item.aspectRatio} · v{item.version}
                </span>
              </button>

              <div className={css.deliverableActions}>
                <span className={`${css.pill} ${st.cls}`} data-testid={`deliverable-status-${item.id}`}>
                  {st.label}
                </span>
                <button
                  type="button"
                  className={css.smallBtn}
                  data-testid={`regen-${item.id}`}
                  onClick={() => onRegenerateDeliverable(item.id)}
                  title="Regenerate only this deliverable without resetting sibling assets"
                >
                  <Icon name="refresh" size={13} />
                  Regenerate
                </button>
                {item.status === 'in_production' ? (
                  <button
                    type="button"
                    className={css.smallBtn}
                    data-testid={`mark-ready-${item.id}`}
                    onClick={() => onMarkReadyForReview(item.id)}
                  >
                    <Icon name="checkCircle" size={13} />
                    Mark Ready
                  </button>
                ) : null}
                {item.status === 'ready_for_review' ? (
                  <button
                    type="button"
                    className={css.primaryBtn}
                    data-testid={`approve-${item.id}`}
                    onClick={() => onApproveDeliverable(item.id)}
                  >
                    <Icon name="check" size={13} />
                    Approve
                  </button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      {selected ? (
        <div className={css.inspectorBox} aria-label="Lightweight Scene Inspector">
          <div className={css.inspectorRow}>
            <strong style={{ fontSize: 13 }}>Scene Inspector: {selected.label}</strong>
            <span className={`${css.pill} ${selected.safeZonePassed ? css.pillGreen : css.pillRed}`}>
              <Icon name="shield" size={12} />
              {selected.safeZonePassed ? 'Safe Zones OK' : 'Safe Zone Warning'}
            </span>
          </div>

          <div className={css.inspectorRow}>
            <div className={css.segmented} role="group" aria-label="Aspect ratio">
              {ASPECT_OPTIONS.map((ratio) => (
                <button
                  key={ratio}
                  type="button"
                  className={`${css.smallBtn} ${selected.aspectRatio === ratio ? css.navBtnActive : ''}`}
                  aria-pressed={selected.aspectRatio === ratio}
                  onClick={() => onUpdateDeliverable(selected.id, { aspectRatio: ratio })}
                >
                  {ratio}
                </button>
              ))}
            </div>

            <button
              type="button"
              className={`${css.smallBtn} ${selected.captionsEnabled ? css.navBtnActive : ''}`}
              aria-pressed={selected.captionsEnabled}
              onClick={() =>
                onUpdateDeliverable(selected.id, { captionsEnabled: !selected.captionsEnabled })
              }
            >
              Closed Captions: {selected.captionsEnabled ? 'ON' : 'OFF'}
            </button>
          </div>

          <p className={css.muted}>
            <strong>Anchor Frame:</strong> {selected.anchorFrameNote}
          </p>
          <p className={css.muted}>
            <strong>Affiliate Slot:</strong> {selected.affiliateProduct ?? 'None attached (non-commercial)'}
          </p>
          <p className={css.muted}>
            <strong>Dubbing Tracks:</strong> {campaign.dubLanguages.join(' · ')}
          </p>
        </div>
      ) : null}
    </section>
  )
}
