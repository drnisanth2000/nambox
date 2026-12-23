import type {
  DedupChoiceId,
  DedupResult,
  MixedSenderGuardResult,
  SpamRescueCandidate,
  SpamRescueScanResult,
} from '../../api/guards'
import { DedupBanner } from './DedupBanner'
import { MixedSenderBadge } from './MixedSenderBadge'
import { SpamRescuePill } from './SpamRescuePill'
import './GuardBanners.css'

export interface GuardBannersProps {
  dedup?: DedupResult | null
  selectedDedupChoice?: DedupChoiceId | null
  dedupBusy?: boolean
  onChooseDedup?: (choice: DedupChoiceId) => void | Promise<void>
  onOpenOriginalRecord?: (recordId: string) => void
  mixedSender?: MixedSenderGuardResult | null
  spamRescue?: SpamRescueScanResult | null
  busySpamCandidateId?: string | null
  onProposeSpamRescue?: (candidate: SpamRescueCandidate) => void | Promise<void>
  onDismissSpamCandidate?: (candidateId: string) => void | Promise<void>
  onDismissSpamPill?: () => void
  defaultSpamExpanded?: boolean
}

/**
 * Composable GB7 guard banners container:
 * - Quiet dismissible Spam Rescue Watchdog pill (V2-31)
 * - 3-option History Dedup strip with link to original record (V2-17)
 * - Trusted-sender Mixed-Sender warning badge (V2-30)
 */
export function GuardBanners({
  dedup = null,
  selectedDedupChoice = null,
  dedupBusy = false,
  onChooseDedup,
  onOpenOriginalRecord,
  mixedSender = null,
  spamRescue = null,
  busySpamCandidateId = null,
  onProposeSpamRescue,
  onDismissSpamCandidate,
  onDismissSpamPill,
  defaultSpamExpanded = false,
}: GuardBannersProps) {
  return (
    <div className="nb-guards-stack" data-testid="guard-banners-stack">
      {spamRescue && (
        <SpamRescuePill
          scan={spamRescue}
          busyCandidateId={busySpamCandidateId}
          onProposeRescue={onProposeSpamRescue}
          onDismissCandidate={onDismissSpamCandidate}
          onDismissPill={onDismissSpamPill}
          defaultExpanded={defaultSpamExpanded}
        />
      )}

      {dedup && (
        <DedupBanner
          result={dedup}
          selectedChoice={selectedDedupChoice}
          busy={dedupBusy}
          onChoose={(choice) => onChooseDedup?.(choice)}
          onOpenOriginal={onOpenOriginalRecord}
        />
      )}

      {mixedSender && <MixedSenderBadge result={mixedSender} />}
    </div>
  )
}
