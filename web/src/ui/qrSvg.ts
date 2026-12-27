// R10: Zero-dependency pure-TypeScript QR Code SVG generator (ISO/IEC 18004 Byte mode, ECC Level L, Versions 1–10).
// Used on TOTP setup to render a scannable SVG QR code from otpauth://totp/... URIs entirely client-side.

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array<ArrayBufferLike> = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const factor = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ poly[j]!
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, factor)
    }
    poly = next
  }
  return poly
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const out = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ out[0]!
    for (let j = 0; j < ecCount - 1; j += 1) {
      out[j] = out[j + 1]!
    }
    out[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        out[j] = out[j]! ^ gfMul(gen[j + 1]!, factor)
      }
    }
  }
  return out
}

interface VersionSpec {
  version: number
  /** Total data codewords at ECC Level L */
  dataCodewords: number
  /** EC codewords per block */
  ecPerBlock: number
  /** Block groups: [count, dataCodewordsPerBlock] */
  groups: ReadonlyArray<readonly [number, number]>
  /** Alignment pattern center coordinates */
  alignment: readonly number[]
}

// ISO/IEC 18004 Table 9 — ECC Level L, Versions 1..10 (byte capacity up to 271 bytes)
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 19, ecPerBlock: 7, groups: [[1, 19]], alignment: [] },
  { version: 2, dataCodewords: 34, ecPerBlock: 10, groups: [[1, 34]], alignment: [6, 18] },
  { version: 3, dataCodewords: 55, ecPerBlock: 15, groups: [[1, 55]], alignment: [6, 22] },
  { version: 4, dataCodewords: 80, ecPerBlock: 20, groups: [[1, 80]], alignment: [6, 26] },
  { version: 5, dataCodewords: 108, ecPerBlock: 26, groups: [[1, 108]], alignment: [6, 30] },
  { version: 6, dataCodewords: 136, ecPerBlock: 18, groups: [[2, 68]], alignment: [6, 34] },
  { version: 7, dataCodewords: 156, ecPerBlock: 20, groups: [[2, 78]], alignment: [6, 22, 38] },
  { version: 8, dataCodewords: 194, ecPerBlock: 24, groups: [[2, 97]], alignment: [6, 24, 42] },
  { version: 9, dataCodewords: 232, ecPerBlock: 30, groups: [[2, 116]], alignment: [6, 26, 46] },
  { version: 10, dataCodewords: 274, ecPerBlock: 18, groups: [[2, 68], [2, 69]], alignment: [6, 28, 50] },
]

// Version info 18-bit BCH codes for versions 7..10 (ISO/IEC 18004 Annex D)
const VERSION_INFO_BITS: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
}

// Precomputed 15-bit format info for ECC Level L (01) and masks 0..7 (masked with 0x5412)
const FORMAT_INFO_L: readonly number[] = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
]

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16
    const totalBits = 4 + countBits + byteLen * 8
    if (totalBits <= spec.dataCodewords * 8) return spec
  }
  throw new RangeError(`QR payload too long (${byteLen} bytes; max 271 bytes)`)
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1)
  }
  // Mode 0100 = Byte
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const maxBits = spec.dataCodewords * 8
  const terminator = Math.min(4, maxBits - bits.length)
  pushBits(0, terminator)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(spec.dataCodewords)
  let idx = 0
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j]!
    out[idx++] = byte
  }
  const padBytes = [0xec, 0x11]
  let padIdx = 0
  while (idx < spec.dataCodewords) {
    out[idx++] = padBytes[padIdx % 2]!
    padIdx += 1
  }
  return out
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (const [count, blockLen] of spec.groups) {
    for (let i = 0; i < count; i += 1) {
      const slice = data.subarray(offset, offset + blockLen)
      offset += blockLen
      dataBlocks.push(slice)
      ecBlocks.push(rsEncode(slice, spec.ecPerBlock))
    }
  }
  const totalLen = data.length + ecBlocks.length * spec.ecPerBlock
  const out = new Uint8Array(totalLen)
  let pos = 0
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length))
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const b of dataBlocks) {
      if (i < b.length) out[pos++] = b[i]!
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      out[pos++] = ec[i]!
    }
  }
  return out
}

export interface QrMatrix {
  size: number
  modules: Uint8Array
}

function setModule(
  modules: Uint8Array,
  isFunc: Uint8Array,
  size: number,
  row: number,
  col: number,
  dark: boolean,
): void {
  if (row < 0 || row >= size || col < 0 || col >= size) return
  const idx = row * size + col
  modules[idx] = dark ? 1 : 0
  isFunc[idx] = 1
}

function drawFinder(modules: Uint8Array, isFunc: Uint8Array, size: number, top: number, left: number): void {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr
      const c = left + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
      const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
      setModule(modules, isFunc, size, r, c, inOuter && (onBorder || inCenter))
    }
  }
}

function drawAlignment(modules: Uint8Array, isFunc: Uint8Array, size: number, centerR: number, centerC: number): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
      setModule(modules, isFunc, size, centerR + dr, centerC + dc, dark)
    }
  }
}

function applyMaskPattern(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function drawFormatBits(modules: Uint8Array, isFunc: Uint8Array, size: number, mask: number): void {
  const bits = FORMAT_INFO_L[mask]!
  for (let i = 0; i <= 5; i += 1) setModule(modules, isFunc, size, 8, i, ((bits >>> (14 - i)) & 1) === 1)
  setModule(modules, isFunc, size, 8, 7, ((bits >>> 8) & 1) === 1)
  setModule(modules, isFunc, size, 8, 8, ((bits >>> 7) & 1) === 1)
  setModule(modules, isFunc, size, 7, 8, ((bits >>> 6) & 1) === 1)
  for (let i = 9; i < 15; i += 1) setModule(modules, isFunc, size, 14 - i, 8, ((bits >>> (14 - i)) & 1) === 1)

  for (let i = 0; i < 7; i += 1) setModule(modules, isFunc, size, size - 1 - i, 8, ((bits >>> (14 - i)) & 1) === 1)
  for (let i = 7; i < 15; i += 1) setModule(modules, isFunc, size, 8, size - 15 + i, ((bits >>> (14 - i)) & 1) === 1)
  // Dark module
  setModule(modules, isFunc, size, size - 8, 8, true)
}

function drawVersionBits(modules: Uint8Array, isFunc: Uint8Array, size: number, version: number): void {
  const bits = VERSION_INFO_BITS[version]
  if (bits === undefined) return
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    setModule(modules, isFunc, size, a, b, dark)
    setModule(modules, isFunc, size, b, a, dark)
  }
}

/** Builds a QR code boolean module matrix (ECC Level L, Byte mode). */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const size = 17 + spec.version * 4
  const modules = new Uint8Array(size * size)
  const isFunc = new Uint8Array(size * size)

  // Finder patterns
  drawFinder(modules, isFunc, size, 0, 0)
  drawFinder(modules, isFunc, size, 0, size - 7)
  drawFinder(modules, isFunc, size, size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0
    setModule(modules, isFunc, size, 6, i, dark)
    setModule(modules, isFunc, size, i, 6, dark)
  }

  // Alignment patterns
  const centers = spec.alignment
  for (const r of centers) {
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue
      drawAlignment(modules, isFunc, size, r, c)
    }
  }

  // Reserve format & version areas before placing data bits
  drawFormatBits(modules, isFunc, size, 0)
  if (spec.version >= 7) drawVersionBits(modules, isFunc, size, spec.version)

  const codewords = interleaveBlocks(encodeDataCodewords(bytes, spec), spec)
  const mask = 0 // Mask 0 ((r + c) % 2 === 0) — deterministic & cleanly balanced for otpauth URIs

  let bitIdx = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1
    for (let step = 0; step < size; step += 1) {
      const row: number = upward ? size - 1 - step : step
      for (let dc = 0; dc < 2; dc += 1) {
        const col: number = rightCol - dc
        const idx = row * size + col
        if (isFunc[idx] === 1) continue
        let bit = false
        if (bitIdx < totalBits) {
          bit = ((codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx += 1
        }
        if (applyMaskPattern(mask, row, col)) bit = !bit
        modules[idx] = bit ? 1 : 0
      }
    }
    upward = !upward
  }

  drawFormatBits(modules, isFunc, size, mask)
  if (spec.version >= 7) drawVersionBits(modules, isFunc, size, spec.version)

  return { size, modules }
}

/** Renders a scannable SVG QR code string with a 4-module quiet zone. */
export function renderQrSvgDataUri(text: string): { viewBox: string; path: string; size: number } {
  const { size, modules } = encodeQrMatrix(text)
  const quiet = 4
  const total = size + quiet * 2
  const parts: string[] = []
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r * size + c] === 1) {
        parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
      }
    }
  }
  return {
    viewBox: `0 0 ${total} ${total}`,
    path: parts.join(''),
    size: total,
  }
}
