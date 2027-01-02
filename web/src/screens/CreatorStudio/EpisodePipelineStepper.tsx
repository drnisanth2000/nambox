// NamBox Creator Pack (Block 7B) — 10-Step Interactive "Living Story" Pipeline Stepper Drawer.
// Shows auto-completed steps, active human approval gates, expandable What/How/When/Why hints,
// can't-miss guardrail pills, and optional Step 11 Productize trigger.
import { useState } from 'react'
import { Icon } from '../../app/icons'
import type { PipelineStep } from './types'
import css from './CreatorStudio.module.css'

export interface EpisodePipelineStepperProps {
  episodeCode: string
  steps: readonly PipelineStep[]
  onApproveGate?: (stepNumber: number) => void
  onProductize?: () => void
  productized?: boolean
}

export function EpisodePipelineStepper({
  episodeCode,
  steps,
  onApproveGate,
  onProductize,
  productized = false,
}: EpisodePipelineStepperProps) {
  const defaultExpanded =
    steps.find((s) => s.status === 'human_gate')?.stepNumber ?? steps[0]?.stepNumber ?? 1
  const [expandedStep, setExpandedStep] = useState<number>(defaultExpanded)

  return (
    <aside className={css.stepperDrawer} aria-label="10-Step Content Pipeline Stepper">
      <div className={css.cardHeader}>
        <div>
          <h2 className={css.cardTitle}>{episodeCode} Living Story</h2>
          <p className={css.muted}>10-step guided checklist · click any step for What / How / When / Why</p>
        </div>
      </div>

      <ol className={css.stepList}>
        {steps.map((step) => {
          const isOpen = expandedStep === step.stepNumber
          const isGate = step.status === 'human_gate'
          const isDone = step.status === 'auto_done'
          const dotClass = isDone
            ? css.stepDotDone
            : isGate
              ? css.stepDotGate
              : css.stepDotQueued

          return (
            <li
              key={step.stepNumber}
              className={`${css.stepItem} ${isGate ? css.stepItemGate : ''}`}
              data-testid={`pipeline-step-${step.stepNumber}`}
            >
              <button
                type="button"
                className={css.stepTrigger}
                aria-expanded={isOpen}
                onClick={() => setExpandedStep(isOpen ? -1 : step.stepNumber)}
              >
                <span className={css.stepLeft}>
                  <span className={`${css.stepDot} ${dotClass}`} aria-hidden="true">
                    {isDone ? <Icon name="check" size={12} /> : step.stepNumber}
                  </span>
                  <span className={css.stepMeta}>
                    <span className={css.stepName}>{step.title}</span>
                    <span className={css.stepShort}>{step.shortStatus}</span>
                  </span>
                </span>
                <span
                  className={`${css.pill} ${
                    isDone ? css.pillGreen : isGate ? css.pillAmber : css.pillBlue
                  }`}
                >
                  {step.guardrailPill}
                </span>
              </button>

              {isOpen ? (
                <div className={css.stepDetails} data-testid={`pipeline-step-details-${step.stepNumber}`}>
                  <dl>
                    <dt>What</dt>
                    <dd>{step.what}</dd>
                    <dt>How</dt>
                    <dd>{step.how}</dd>
                    <dt>When</dt>
                    <dd>{step.when}</dd>
                    <dt>Why</dt>
                    <dd>{step.why}</dd>
                  </dl>
                  {isGate && onApproveGate ? (
                    <div className={css.actionRow} style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className={css.primaryBtn}
                        data-testid={`approve-gate-${step.stepNumber}`}
                        onClick={() => onApproveGate(step.stepNumber)}
                      >
                        <Icon name="checkCircle" size={13} />
                        Approve Human Gate
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </li>
          )
        })}
      </ol>

      <div className={css.inspectorBox}>
        <div className={css.inspectorRow}>
          <strong style={{ fontSize: 12.5 }}>Step 11 (Optional): Productize</strong>
          <span className={`${css.pill} ${css.pillPurple}`}>KDP / Course / Skill</span>
        </div>
        <p className={css.muted}>
          When an episode outperforms baseline, compile the playlist into a book chapter or Astro mini-course.
        </p>
        <button
          type="button"
          className={css.smallBtn}
          disabled={productized}
          onClick={onProductize}
        >
          <Icon name="sparkle" size={13} />
          {productized ? 'Queued for Productize Compiler' : 'Queue for Book / Course'}
        </button>
      </div>
    </aside>
  )
}
