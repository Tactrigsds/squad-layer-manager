// JSON for what the MCP server and the REST API answer with. Discord ids are bigints, and some outputs carry Maps and
// Sets.
//
// With `layerIds: 'text'`, a dense layer id is written as its layer text. A dense id names a layer only within the
// layer data the server has loaded, which an API caller cannot fetch, so text is the form an API caller can use. Dense
// ids are found by field name: layerId, layerIds, <x>LayerId and <x>LayerIds (not playerId), and `extraLayerIdKeys`.
// Conversion happens in the replacer, so an output shared between stream subscribers is never copied.

import * as L from '@/models/layer.models'

export type LayerIdForm = 'text' | 'dense'

export type Options = { layerIds?: LayerIdForm; extraLayerIdKeys?: ReadonlySet<string> }

export function stringify(value: unknown, opts?: Options) {
	const replacer = opts?.layerIds === 'text' ? replacerWithLayerText(opts.extraLayerIdKeys ?? NO_KEYS) : plainReplacer
	return JSON.stringify(value, replacer)
}

export function isLayerIdKey(key: string) {
	return key === 'layerId' || key === 'layerIds' || /[a-z0-9]LayerIds?$/.test(key)
}

const NO_KEYS: ReadonlySet<string> = new Set()

function plainReplacer(_key: string, value: unknown) {
	if (typeof value === 'bigint') return value.toString()
	if (value instanceof Map) return Object.fromEntries(value)
	if (value instanceof Set) return [...value]
	return value
}

function replacerWithLayerText(extraKeys: ReadonlySet<string>) {
	return (key: string, value: unknown) => {
		value = plainReplacer(key, value)
		if (!isLayerIdKey(key) && !extraKeys.has(key)) return value
		if (typeof value === 'number') return layerText(value)
		if (Array.isArray(value) && value.some((v) => typeof v === 'number')) {
			return value.map((v) => (typeof v === 'number' ? layerText(v) : v))
		}
		return value
	}
}

// a dense id the loaded layer data does not hold is left as it is
function layerText(id: number): string | number {
	try {
		return L.toLayerText(id as L.DenseLayerId)
	} catch {
		return id
	}
}
