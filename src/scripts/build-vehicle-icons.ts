import * as fs from 'node:fs'
import * as path from 'node:path'

import * as Dds from '@/lib/dds'
import * as Raster from '@/lib/raster'

// Turns Squad's vehicle map icon textures into the masks the layer details panel draws. The textures come out of
// the game's containers as DDS:
//
//     cd tools/layer-extractor
//     dotnet run -- --vanilla textures:VehicleMapIcons --out /tmp/squad-icons
//     pnpm build:vehicle-icons /tmp/squad-icons
//
// Each texture is the icon painted white on a flat grey plate, with alpha marking only the outer body. The plate
// is what separates art from background, so coverage comes from normalizing luminance off it, and the result
// ships as a white PNG whose alpha is that coverage. The panel draws it as a CSS mask filled with currentColor,
// so one file serves both themes.

const OUT_DIR = path.join(import.meta.dirname, '../assets/vehicle-icons')

/** White, with the icon's coverage in alpha. The plate is the image's most common luminance. */
function mask({ width, height, rgba }: Dds.Decoded): Uint8Array {
	const luminance = new Uint8Array(width * height)
	const histogram = new Uint32Array(256)
	for (let i = 0; i < luminance.length; i++) {
		const v = Math.round(0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2])
		luminance[i] = v
		histogram[v]++
	}
	let plate = 0
	for (let v = 1; v < 256; v++) if (histogram[v] > histogram[plate]) plate = v
	if (plate >= 250) throw new Error('no plate to normalize against: the texture is mostly white')

	const out = new Uint8Array(width * height * 4)
	for (let i = 0; i < luminance.length; i++) {
		out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 255
		out[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(((luminance[i] - plate) * 255) / (255 - plate))))
	}
	return out
}

async function main() {
	const srcDir = process.argv[2]
	if (!srcDir) throw new Error('usage: build-vehicle-icons <dir of .dds textures>')

	fs.rmSync(OUT_DIR, { recursive: true, force: true })
	fs.mkdirSync(OUT_DIR, { recursive: true })
	let written = 0
	for (const file of fs
		.readdirSync(srcDir)
		.filter((f) => f.endsWith('.dds'))
		.sort()) {
		const decoded = Dds.decode(fs.readFileSync(path.join(srcDir, file)))
		if (decoded.width !== decoded.height) throw new Error(`${file} is ${decoded.width}x${decoded.height}, expected a square`)
		// the T_ prefix is inconsistent across the set, and vehicle records spell it both ways
		const name = path.basename(file, '.dds').replace(/^T_/, '').toLowerCase()
		fs.writeFileSync(path.join(OUT_DIR, `${name}.png`), Raster.png(mask(decoded), decoded.width))
		written++
	}
	console.log(`wrote ${written} icon(s) to ${path.relative(process.cwd(), OUT_DIR)}`)
}

await main()
