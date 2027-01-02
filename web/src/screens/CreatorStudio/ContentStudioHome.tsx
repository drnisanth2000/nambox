// NamBox Creator Pack (Block 7B) — 6-Tile Content Studio Home + Collapsible "Needs you now (2 min)" Strip.
import { useState } from 'react'
import { Icon } from '../../app/icons'
import {
  CREATOR_TILES,
  type CreatorTileId,
  type NeedsYouItem,
} from './types'
import css from './CreatorStudio.module.css'

const TONE_CLASS = {
  blue: css.pillBlue,
  amber: css.pillAmber,
  green: css.pillGreen,
  purple: css.pillPurple,
  red: css.pillRed,
} as const

export interface ContentStudioHomeProps {
  activeTile: CreatorTileId
  needsYouItems: readonly NeedsYouItem[]
  onSelectTile: (tile: CreatorTileId) => void
}

export function ContentStudioHome({
  activeTile,
  needsYouItems,
  onSelectTile,
}: ContentStudioHomeProps) {
  const [stripExpanded, setStripExpanded] = useState(true)

  return (
    <>
      {needsYouItems.length > 0 ? (
        <section className={css.needsStrip} aria-label="Needs you now">
          <div className={css.needsHeader}>
            <span className={css.needsTitle}>
              <Icon name="clock" size={15} />
              Needs you now (2 min)
              <span className={`${css.pill} ${css.pillAmber}`}>{needsYouItems.length}</span>
            </span>
            <button
              type="button"
              className={css.smallBtn}
              onClick={() => setStripExpanded((v) => !v)}
              aria-expanded={stripExpanded}
            >
              {stripExpanded ? 'Hide' : 'Show'}
            </button>
          </div>
          {stripExpanded ? (
            <div className={css.needsList}>
              {needsYouItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={css.needsRow}
                  onClick={() => onSelectTile(item.targetTile)}
                >
                  <span>{item.title}</span>
                  <span className={`${css.pill} ${TONE_CLASS[item.severity]}`}>{item.etaLabel}</span>
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <section aria-label="Content Studio modules">
        <div className={css.tileGrid}>
          {CREATOR_TILES.map((tile) => {
            const isActive = tile.id === activeTile
            return (
              <button
                key={tile.id}
                type="button"
                className={`${css.tileCard} ${isActive ? css.tileCardActive : ''}`}
                aria-pressed={isActive}
                data-testid={`creator-tile-${tile.id}`}
                onClick={() => onSelectTile(tile.id)}
              >
                <div className={css.tileTop}>
                  <span className={css.tileNumber}>{tile.number}</span>
                  <span className={`${css.pill} ${TONE_CLASS[tile.badgeTone]}`}>
                    {tile.badgeCount}
                  </span>
                </div>
                <h2 className={css.tileTitle}>
                  <Icon name={tile.icon} size={16} />
                  {tile.title}
                </h2>
                <p className={css.tileSubtitle}>{tile.subtitle}</p>
                <span className={css.tileMetric}>{tile.metricLabel}</span>
              </button>
            )
          })}
        </div>
      </section>
    </>
  )
}
