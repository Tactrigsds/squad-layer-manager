import { describe, expect, it } from 'vitest'

import * as ApiJson from './api-json.models'
import * as L from './layer.models'

describe('ApiJson.stringify', () => {
	const NARVA = 'Narva_RAAS_v1:USA+CombinedArms:RGF+CombinedArms'
	const dense = L.fromLayerText(NARVA) as number
	const parse = (value: unknown, opts?: ApiJson.Options) => JSON.parse(ApiJson.stringify(value, opts))

	it('writes dense ids as layer text in fields named for layer ids, and leaves player ids alone', () => {
		const out = parse(
			{
				layerId: dense,
				nextLayerId: dense,
				prevLayerIds: [dense, NARVA],
				playerId: 7,
				playerIds: [7, 8],
				nested: [{ tally: [{ layerId: dense, votes: 3 }] }],
				byId: new Map([['a', { layerId: dense }]]),
			},
			{ layerIds: 'text' },
		)
		expect(out).toEqual({
			layerId: NARVA,
			nextLayerId: NARVA,
			prevLayerIds: [NARVA, NARVA],
			playerId: 7,
			playerIds: [7, 8],
			nested: [{ tally: [{ layerId: NARVA, votes: 3 }] }],
			byId: { a: { layerId: NARVA } },
		})
	})

	it('converts the extra keys a procedure declares, leaving text choices as they are', () => {
		const extra = new Set(['choices'])
		expect(parse({ choices: [dense] }, { layerIds: 'text', extraLayerIdKeys: extra })).toEqual({ choices: [NARVA] })
		expect(parse({ choices: ['yes', 'no'] }, { layerIds: 'text', extraLayerIdKeys: extra })).toEqual({ choices: ['yes', 'no'] })
	})

	it('keeps dense ids when asked to, and an id the layer data does not hold', () => {
		expect(parse({ layerId: dense, id: 10n })).toEqual({ layerId: dense, id: '10' })
		expect(parse({ layerId: Number.MAX_SAFE_INTEGER }, { layerIds: 'text' })).toEqual({ layerId: Number.MAX_SAFE_INTEGER })
	})
})
