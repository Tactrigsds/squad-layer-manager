// Decodes the DDS files tools/layer-extractor writes: DXT1, DXT3, DXT5 and uncompressed BGRA8, top mip only.

export type Decoded = { width: number; height: number; rgba: Uint8Array }

export function decode(buf: Buffer): Decoded {
	if (buf.readUInt32LE(0) !== 0x20534444) throw new Error('not a DDS file')
	const height = buf.readUInt32LE(12)
	const width = buf.readUInt32LE(16)
	const flags = buf.readUInt32LE(80)
	const fourCc = buf.toString('ascii', 84, 88)
	const data = buf.subarray(128)
	const rgba = new Uint8Array(width * height * 4)

	if ((flags & 0x4) === 0) {
		for (let i = 0; i < width * height; i++) {
			rgba[i * 4] = data[i * 4 + 2]
			rgba[i * 4 + 1] = data[i * 4 + 1]
			rgba[i * 4 + 2] = data[i * 4]
			rgba[i * 4 + 3] = data[i * 4 + 3]
		}
		return { width, height, rgba }
	}
	if (fourCc !== 'DXT1' && fourCc !== 'DXT3' && fourCc !== 'DXT5') throw new Error(`unhandled DDS format ${fourCc}`)

	const blockBytes = fourCc === 'DXT1' ? 8 : 16
	const colourOffset = fourCc === 'DXT1' ? 0 : 8
	const c = new Uint8Array(12)
	const a = new Uint8Array(8)
	const alpha = new Uint8Array(16)
	for (let by = 0; by < height; by += 4) {
		for (let bx = 0; bx < width; bx += 4) {
			const block = ((by / 4) * (width / 4) + bx / 4) * blockBytes
			decodeBlockAlpha(fourCc, data, block, a, alpha)
			const colour = block + colourOffset
			const packed0 = data.readUInt16LE(colour)
			const packed1 = data.readUInt16LE(colour + 2)
			for (const [slot, packed] of [
				[0, packed0],
				[1, packed1],
			] as const) {
				c[slot * 3] = (((packed >> 11) & 0x1f) * 255) / 31
				c[slot * 3 + 1] = (((packed >> 5) & 0x3f) * 255) / 63
				c[slot * 3 + 2] = ((packed & 0x1f) * 255) / 31
			}
			// DXT1 with packed0 <= packed1 is the 3-colour mode, where slot 3 is transparent black
			const threeColour = fourCc === 'DXT1' && packed0 <= packed1
			for (let i = 0; i < 3; i++) {
				if (threeColour) {
					c[6 + i] = (c[i] + c[3 + i]) / 2
					c[9 + i] = 0
				} else {
					c[6 + i] = (2 * c[i] + c[3 + i]) / 3
					c[9 + i] = (c[i] + 2 * c[3 + i]) / 3
				}
			}
			const indices = data.readUInt32LE(colour + 4)
			for (let p = 0; p < 16; p++) {
				const x = bx + (p & 3)
				const y = by + (p >> 2)
				if (x >= width || y >= height) continue
				const index = (indices >> (p * 2)) & 0x3
				const out = (y * width + x) * 4
				rgba[out] = c[index * 3]
				rgba[out + 1] = c[index * 3 + 1]
				rgba[out + 2] = c[index * 3 + 2]
				rgba[out + 3] = threeColour && index === 3 ? 0 : alpha[p]
			}
		}
	}
	return { width, height, rgba }
}

// fills `alpha` with the block's 16 alpha values, row-major
function decodeBlockAlpha(fourCc: 'DXT1' | 'DXT3' | 'DXT5', data: Buffer, block: number, a: Uint8Array, alpha: Uint8Array) {
	if (fourCc === 'DXT1') {
		alpha.fill(255)
		return
	}
	if (fourCc === 'DXT3') {
		for (let p = 0; p < 16; p++) alpha[p] = ((data[block + (p >> 1)] >> ((p & 1) * 4)) & 0xf) * 17
		return
	}
	a[0] = data[block]
	a[1] = data[block + 1]
	if (a[0] > a[1]) {
		for (let k = 1; k < 7; k++) a[k + 1] = ((7 - k) * a[0] + k * a[1]) / 7
	} else {
		for (let k = 1; k < 5; k++) a[k + 1] = ((5 - k) * a[0] + k * a[1]) / 5
		a[6] = 0
		a[7] = 255
	}
	// 48 bits of 3-bit indices, read as two 24-bit halves so plain numbers hold them
	const low = data[block + 2] | (data[block + 3] << 8) | (data[block + 4] << 16)
	const high = data[block + 5] | (data[block + 6] << 8) | (data[block + 7] << 16)
	for (let p = 0; p < 8; p++) alpha[p] = a[(low >> (p * 3)) & 0x7]
	for (let p = 0; p < 8; p++) alpha[p + 8] = a[(high >> (p * 3)) & 0x7]
}
