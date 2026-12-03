import * as Typo from '@/components/typography'
import { z } from '@/lib/zod'
import * as LQY from '@/models/layer-queries.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import type * as SM from '@/models/squad.models'

export function toShortUnit(unit: string | null) {
	if (unit === null) return ''
	return L.StaticLayerComponents.unitShortNames[unit] ?? unit
}

export const NULL_DISPLAY = ' - '
export const MISSING_DISPLAY = ' - '

export const LAYER_DISPLAY_PROP = z.enum(['map', 'gamemode', 'layer', 'factions', 'units'])
export type LayerDisplayProp = z.infer<typeof LAYER_DISPLAY_PROP>

export function displayLayer(
	_possibleUnknown: L.UnvalidatedLayer | L.LayerId,
	you?: 1 | 2,
	displayProps?: LayerDisplayProp[],
	delimit?: string,
) {
	const possibleUnknown = L.toLayer(_possibleUnknown)
	if (L.isKnownLayer(possibleUnknown)) {
		return toShortLayerName(possibleUnknown, you, displayProps, delimit)
	}

	return rawLayerName(possibleUnknown)
}

// a layer the layer data does not hold, named the way an admin would type it: its server command arguments
export function rawLayerName(layer: L.UnvalidatedLayer) {
	return L.getLayerCommand(layer, 'none')
}

export type LayerDisplayPropsStatuses = Record<LayerDisplayProp, boolean>

export function toDisplayPropStatuses(displayProps: LayerDisplayProp[]): LayerDisplayPropsStatuses {
	const statuses = {} as LayerDisplayPropsStatuses
	for (const prop of LAYER_DISPLAY_PROP.options) {
		statuses[prop] = displayProps.includes(prop)
	}
	return statuses
}

export function fromDisplayPropStatuses(statuses: LayerDisplayPropsStatuses): LayerDisplayProp[] {
	const displayProps: LayerDisplayProp[] = []
	for (const prop of LAYER_DISPLAY_PROP.options) {
		if (statuses[prop]) {
			displayProps.push(prop)
		}
	}
	return displayProps
}

// a Training layer's name repeats its factions, so it is cut down to the map when the factions are shown beside it
export function displayLayerString(layer: Pick<L.KnownLayer, 'Layer' | 'Map' | 'Gamemode'>, showsFactions: boolean) {
	return showsFactions && layer.Gamemode === 'Training' ? layer.Map : layer.Layer
}

export function toFullLayerName(layer: L.KnownLayer, you?: 1 | 2, displayProps?: LayerDisplayProp[]) {
	// If no display props specified, show everything
	if (!displayProps || displayProps.length === 0) {
		const subfaction1 = layer.Unit_1 ? ` ${layer.Unit_1}` : ''
		const subfaction2 = layer.Unit_2 ? ` ${layer.Unit_2}` : ''
		const youMarker1 = you === 1 ? ' (your team)' : ''
		const youMarker2 = you === 2 ? ' (your team)' : ''
		return `${displayLayerString(layer, true)} - ${layer.Faction_1}${subfaction1}${youMarker1} vs ${layer.Faction_2}${subfaction2}${youMarker2}`
	}

	const showLayer = displayProps.includes('layer') || displayProps.includes('map') || displayProps.includes('gamemode')
	const showFactions = displayProps.includes('factions')
	const showUnits = displayProps.includes('units')

	const parts: string[] = []

	if (showLayer) {
		parts.push(displayLayerString(layer, showFactions))
	}

	let teamsDisplay = ''
	if (showFactions || showUnits) {
		const youMarker1 = you === 1 ? ' (your team)' : ''
		const youMarker2 = you === 2 ? ' (your team)' : ''

		if (showFactions && showUnits) {
			// Show both factions and units
			const subfaction1 = layer.Unit_1 ? ` ${layer.Unit_1}` : ''
			const subfaction2 = layer.Unit_2 ? ` ${layer.Unit_2}` : ''
			teamsDisplay = `${layer.Faction_1}${subfaction1}${youMarker1} vs ${layer.Faction_2}${subfaction2}${youMarker2}`
		} else if (showFactions) {
			// Show only factions
			teamsDisplay = `${layer.Faction_1}${youMarker1} vs ${layer.Faction_2}${youMarker2}`
		} else if (showUnits) {
			// Show only units without factions
			const unit1 = layer.Unit_1 || ''
			const unit2 = layer.Unit_2 || ''
			if (unit1 || unit2) {
				teamsDisplay = `${unit1}${youMarker1} vs ${unit2}${youMarker2}`.trim()
			}
		}

		if (teamsDisplay) {
			parts.push(teamsDisplay)
		}
	}

	return parts.join(' - ')
}

export function toFullLayerNameFromId(id: L.LayerId, you?: 1 | 2, displayProps?: LayerDisplayProp[]) {
	const layer = L.toLayer(id)
	if (L.isKnownLayer(layer)) return toFullLayerName(layer, you, displayProps)
	return rawLayerName(layer)
}

export function toShortLayerName(layer: L.KnownLayer, you?: 1 | 2, displayProps?: LayerDisplayProp[], delimit?: string) {
	// If no display props specified, show everything
	if (!displayProps || displayProps.length === 0) {
		const subfaction1 = toShortUnit(layer.Unit_1)
		const subFaction2 = toShortUnit(layer.Unit_2)
		let txt = displayLayerString(layer, true)
		txt += ` - ${layer.Faction_1}${subfaction1 ? ` ${subfaction1}` : ''}${you === 1 ? ' (you)' : ''}`.trimEnd()
		txt += ' vs '
		txt += `${layer.Faction_2}${subFaction2 ? ` ${subFaction2}` : ''}${you === 2 ? ' (you)' : ''}`.trim()
		return txt
	}

	const showMap = displayProps.includes('map')
	const showGamemode = displayProps.includes('gamemode')
	const showLayer = displayProps.includes('layer')
	const showFactions = displayProps.includes('factions')
	const showUnits = displayProps.includes('units')

	const parts: string[] = []

	if (showLayer) {
		// 'layer' shows the full layer string (map + gamemode + version)
		parts.push(displayLayerString(layer, showFactions))
	} else {
		// Show individual components as requested
		const layerComponents: string[] = []
		if (showMap) {
			layerComponents.push(layer.Map)
		}
		if (showGamemode) {
			layerComponents.push(layer.Gamemode)
		}
		if (layerComponents.length > 0) {
			parts.push(layerComponents.join(' '))
		}
	}

	let teamsDisplay = ''
	if (showFactions || showUnits) {
		const youMarker1 = you === 1 ? ' (your team)' : ''
		const youMarker2 = you === 2 ? ' (your team)' : ''

		if (showFactions && showUnits) {
			// Show both factions and units
			const subfaction1 = toShortUnit(layer.Unit_1)
			const subFaction2 = toShortUnit(layer.Unit_2)
			const team1 = `${layer.Faction_1}${subfaction1 ? ` ${subfaction1}` : ''}${youMarker1}`.trim()
			const team2 = `${layer.Faction_2}${subFaction2 ? ` ${subFaction2}` : ''}${youMarker2}`.trim()
			teamsDisplay = `${team1} vs ${team2}`
		} else if (showFactions) {
			// Show only factions
			teamsDisplay = `${layer.Faction_1}${youMarker1} vs ${layer.Faction_2}${youMarker2}`.trim()
		} else if (showUnits) {
			// Show only units without factions
			const subfaction1 = toShortUnit(layer.Unit_1)
			const subFaction2 = toShortUnit(layer.Unit_2)
			if (subfaction1 || subFaction2) {
				const unit1 = `${subfaction1}${youMarker1}`.trim()
				const unit2 = `${subFaction2}${youMarker2}`.trim()
				teamsDisplay = `${unit1} vs ${unit2}`.trim()
			}
		}

		if (teamsDisplay) {
			parts.push(teamsDisplay)
		}
	}

	return parts.join(delimit ?? ' - ')
}

export function toShortTeamsDisplay(layer: Partial<L.KnownLayer>, you?: 1 | 2, displayProps?: LayerDisplayProp[]) {
	// If no display props specified, show both factions and units
	const showFactions = !displayProps || displayProps.length === 0 || displayProps.includes('factions')
	const showUnits = !displayProps || displayProps.length === 0 || displayProps.includes('units')

	if (!showFactions && !showUnits) {
		return ''
	}

	const youMarker1 = you === 1 ? ' (your team)' : ''
	const youMarker2 = you === 2 ? ' (your team)' : ''

	if (showFactions && showUnits) {
		// Show both factions and units
		const subfaction1 = toShortUnit(layer.Unit_1 ?? null)
		const subFaction2 = toShortUnit(layer.Unit_2 ?? null)
		let txt = `${layer.Faction_1}${subfaction1 ? ` ${subfaction1}` : ''}${youMarker1}`.trim()
		txt += ' vs '
		txt += `${layer.Faction_2}${subFaction2 ? ` ${subFaction2}` : ''}${youMarker2}`.trim()
		return txt
	} else if (showFactions) {
		// Show only factions
		let txt = `${layer.Faction_1}${youMarker1}`.trim()
		txt += ' vs '
		txt += `${layer.Faction_2}${youMarker2}`.trim()
		return txt
	} else if (showUnits) {
		// Show only units
		const subfaction1 = toShortUnit(layer.Unit_1 ?? null)
		const subFaction2 = toShortUnit(layer.Unit_2 ?? null)
		let txt = `${subfaction1}${youMarker1}`.trim()
		txt += ' vs '
		txt += `${subFaction2}${youMarker2}`.trim()
		return txt.trim()
	}

	return ''
}

export function toShortLayerNameFromId(id: L.LayerId, you?: 1 | 2, displayProps?: LayerDisplayProp[]) {
	return displayLayer(id, you, displayProps)
}

export function toExtraShortLayerNameFromId(id: L.LayerId, you?: 1 | 2, displayProps?: LayerDisplayProp[]) {
	return toShortLayerNameFromId(id, you, displayProps).replace(' - ', ' ')
}

export function getColumnExtraStyles(
	column: keyof L.KnownLayer,
	teamParity: number | undefined,
	_displayLayersNormalized: boolean,
	descriptors?: LQY.MatchDescriptor[],
) {
	if (!descriptors) return
	const properties = LQY.resolveRepeatedFieldToDescriptorMap(descriptors, teamParity ?? 0)
	if (properties.has(column)) {
		return Typo.ConstraintViolationDescriptor
	}
}

export function getAllExtraStyles(
	_layer: L.UnvalidatedLayer | L.LayerId,
	teamParity: number | undefined,
	displayLayersNormalized: boolean,
	descriptors?: LQY.MatchDescriptor[],
) {
	const layer = L.toLayer(_layer)
	const extraStyles: Record<string, string | undefined> = {}
	if (!descriptors) return extraStyles
	for (const key of Object.keys(layer)) {
		extraStyles[key] = getColumnExtraStyles(key as keyof L.UnvalidatedLayer, teamParity, displayLayersNormalized, descriptors)
	}
	return extraStyles
}

// four hues clear of every status hue: raw slots teal / coral, normalized violet / sky (theme.css --team*)
export const TEAM_COLORS = {
	teamA: '#a985f5',
	teamB: '#52b8f0',
	team1: '#3ec6b4',
	team2: '#f28b5c',
}

export function getTeamColor(teamId: SM.TeamId, parity: number, normalize: boolean) {
	if (!normalize) {
		return TEAM_COLORS[`team${teamId}`]
	}
	const normedId = MH.getNormedTeamId(teamId, parity)
	return TEAM_COLORS[`team${normedId}`]
}

// a ratio to two places, or a dash when there is nothing to divide by

// a score as the layer table shows it: two places, signed when positive
export function formatScore(value: number) {
	const formatted = value.toFixed(2)
	if (parseFloat(formatted) > 0) return `+${formatted}`
	return formatted
}
