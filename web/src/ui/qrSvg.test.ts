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

  it('writes identical 15-bit Copy 1 and Copy 2 format info and fixed dark module across versions', () => {
    const samples = [
      'otpauth://totp/NB:a?secret=JBSWY3DP',
      'otpauth://totp/NamBox:owner%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=NamBox&digits=6&period=30',
      `otpauth://totp/NamBox:owner%40example.test?secret=${'A'.repeat(160)}&issuer=NamBox`,
    ]
    const expectedBits = 0x77c4 // ECC Level L, Mask 0
    for (const sample of samples) {
      const { size, modules } = encodeQrMatrix(sample)
      // Fixed dark module at (size - 8, 8)
      expect(modules[(size - 8) * size + 8]).toBe(1)
      // Copy 1 & Copy 2 format bit 7 ((8,8) and (8, size - 8)) must both match expectedBits bit 7
      const bit7 = (expectedBits >>> 7) & 1
      expect(modules[8 * size + 8]).toBe(bit7)
      expect(modules[8 * size + (size - 8)]).toBe(bit7)
      // Verify all 7 vertical Copy 2 bits match Copy 1
      for (let i = 0; i < 7; i += 1) {
        const expected = (expectedBits >>> (14 - i)) & 1
        expect(modules[(size - 1 - i) * size + 8]).toBe(expected)
      }
      // Verify all 8 horizontal Copy 2 bits match expectedBits
      for (let i = 7; i < 15; i += 1) {
        const expected = (expectedBits >>> (14 - i)) & 1
        expect(modules[8 * size + (size - 15 + i)]).toBe(expected)
      }
    }
  })

  it('throws RangeError for oversized payloads', () => {
    expect(() => encodeQrMatrix('x'.repeat(300))).toThrow(RangeError)
  })
})
