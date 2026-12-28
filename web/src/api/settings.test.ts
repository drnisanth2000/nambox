// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { addTaxonomyItem, type TaxonomyConfig } from './settings'

describe('settings taxonomy client (R3-04 Major #2)', () => {
  it('addTaxonomyItem unwraps res.taxonomy and dispatches nambox:taxonomy-updated', async () => {
    const taxonomy: TaxonomyConfig = {
      workspaces: [{ id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false }],
      nb_labels: [{ id: 'lbl-needs-reply', name: 'Needs reply', color: '#E8F0FE', archived: false }],
      tags: [{ id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false }],
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          item: taxonomy.nb_labels[0],
          taxonomy,
          created: true,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const onUpdated = vi.fn()
    window.addEventListener('nambox:taxonomy-updated', onUpdated)
    try {
      const result = await addTaxonomyItem('nb_labels', 'Needs reply', '#E8F0FE')
      expect(result).toEqual(taxonomy)
      expect(result.nb_labels).toHaveLength(1)
      expect(onUpdated).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('nambox:taxonomy-updated', onUpdated)
      fetchSpy.mockRestore()
    }
  })
})
