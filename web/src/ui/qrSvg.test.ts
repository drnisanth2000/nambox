import { describe, expect, it } from 'vitest'
import { encodeQrMatrix, renderQrSvgDataUri } from './qrSvg'

describe('qrSvg (R10)', () => {
  it('encodes an otpauth TOTP URI into a valid QR matrix with finder patterns', () => {
    const uri = 'otpauth://totp/NamBox:owner%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=NamBox&digits=6&period=30'
    const { size, modules } = encodeQrMatrix(uri)
    expect(size).toBeGreaterThanOrEqual(21)
    expect((size - 17) % 4).toBe(0)
    expect(modules.length).toBe(size * size)
    // Top-left finder pattern corner and center must be dark
    expect(modules[0]).toBe(1)
    expect(modules[3 * size + 3]).toBe(1)
    // Top-right finder pattern corner must be dark
    expect(modules[size - 1]).toBe(1)
    // Bottom-left finder pattern corner must be dark
    expect(modules[(size - 1) * size]).toBe(1)
  })

  it('renders an SVG path with 4-module quiet zone', () => {
    const uri = 'otpauth://totp/NamBox:owner%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=NamBox'
    const svg = renderQrSvgDataUri(uri)
    expect(svg.viewBox).toBe(`0 0 ${svg.size} ${svg.size}`)
    expect(svg.path.startsWith('M')).toBe(true)
    expect(svg.path).toContain('h1v1h-1z')
  })

  it('throws RangeError for oversized payloads', () => {
    expect(() => encodeQrMatrix('x'.repeat(300))).toThrow(RangeError)
  })
})
