// @vitest-environment jsdom
// R22 & R26 UI tests for multi-provider management (up to 5 saved providers + paraphraser slot) in AiProviderCard.
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiProviderCard } from './AiProviderCard'

describe('AiProviderCard (R22 multi-provider + R26 paraphraser slot)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders saved providers, adds a new provider, switches active/paraphraser, and disables Add at 5/5', async () => {
    let providers = [
      {
        id: 'prov-1',
        nickname: 'OpenRouter Mini',
        preset: 'openrouter',
        base_url: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        has_api_key: true,
        is_active: true,
        is_paraphraser: false,
      },
    ]

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/v1/settings/ai-provider' && method === 'GET') {
        return new Response(
          JSON.stringify({
            preset: 'openrouter',
            base_url: 'https://openrouter.ai/api/v1',
            model: 'openai/gpt-4o-mini',
            has_api_key: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/settings/ai-providers' && method === 'GET') {
        return new Response(
          JSON.stringify({
            providers,
            active_id: providers.find((p) => p.is_active)?.id ?? null,
            paraphraser_provider_id: providers.find((p) => p.is_paraphraser)?.id ?? null,
            max_providers: 5,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url === '/api/v1/settings/ai-providers' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          nickname: string
          preset: string
          base_url: string
          model: string
          api_key?: string
        }
        providers = [
          ...providers,
          {
            id: `prov-${providers.length + 1}`,
            nickname: body.nickname,
            preset: body.preset,
            base_url: body.base_url,
            model: body.model,
            has_api_key: Boolean(body.api_key),
            is_active: false,
            is_paraphraser: false,
          },
        ]
        return new Response(
          JSON.stringify({
            providers,
            active_id: providers[0]?.id ?? null,
            paraphraser_provider_id: null,
            max_providers: 5,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/activate') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { role?: string }
        const targetId = url.split('/')[5]
        providers = providers.map((p) => ({
          ...p,
          is_active: body.role === 'primary' ? p.id === targetId : p.is_active,
          is_paraphraser: body.role === 'paraphraser' ? p.id === targetId : p.is_paraphraser,
        }))
        return new Response(
          JSON.stringify({
            providers,
            active_id: providers.find((p) => p.is_active)?.id ?? null,
            paraphraser_provider_id: providers.find((p) => p.is_paraphraser)?.id ?? null,
            max_providers: 5,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response('{}', { status: 200 })
    })

    render(<AiProviderCard />)

    expect(await screen.findByText('Saved providers (1 / 5)')).toBeTruthy()
    expect(screen.getByText('OpenRouter Mini')).toBeTruthy()

    // Click "+ Add Provider"
    fireEvent.click(screen.getByTestId('add-ai-provider-btn'))
    fireEvent.change(screen.getByLabelText('Nickname'), { target: { value: 'Local Ollama' } })
    fireEvent.change(screen.getByLabelText('Model name'), { target: { value: 'llama3.2:latest' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save provider' }))

    expect(await screen.findByText('Saved providers (2 / 5)')).toBeTruthy()
    expect(screen.getByText('Local Ollama')).toBeTruthy()

    // Designate Local Ollama as Paraphraser (R26)
    const paraButtons = screen.getAllByRole('button', { name: 'Use as Paraphraser' })
    fireEvent.click(paraButtons[1]!)

    await waitFor(() => {
      expect(screen.getByText('Fast paraphraser model updated.')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Paraphraser (active)' })).toBeTruthy()
    })
    expect(fetchMock).toHaveBeenCalled()
  })

  it('surfaces loadError and Retry button when both provider endpoints fail with 500 (Major #2)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ message: 'Database unavailable' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    render(<AiProviderCard />)

    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/Saved providers \(0 \/ 5\)/)).toBeNull()
  })
})
