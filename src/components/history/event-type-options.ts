import type { ComboBoxOption } from '@/components/combo-box/combo-box.tsx'
import type { ComboBoxGroupingDef } from '@/components/combo-box/options.ts'
import * as HistoryMsgs from '@/messages/history.messages'
import * as HQ from '@/models/history.models'
import { tr } from '@/systems/messages.client'

// Event types as a picker shows them, grouped by the family that raises them, rather than ninety names in one flat
// list.

export const EVENT_FAMILY_GROUPING = 'eventFamily'

let groupings: ComboBoxGroupingDef[] | undefined

// cached for a stable identity: a fresh array per render rebuilds every option list downstream
export function eventTypeGroupings(): ComboBoxGroupingDef[] {
	groupings ??= [
		{
			key: EVENT_FAMILY_GROUPING,
			label: tr.text(HistoryMsgs.eventFamilyGrouping()),
			groups: [
				{ key: 'server', label: tr.text(HistoryMsgs.eventFamilyServer()) },
				{ key: 'app', label: tr.text(HistoryMsgs.eventFamilyApp()) },
			],
		},
	]
	return groupings
}

export const EVENT_TYPE_OPTIONS: ComboBoxOption<string>[] = HQ.EVENT_TYPES.map((type) => ({
	value: type,
	groups: { [EVENT_FAMILY_GROUPING]: [HQ.eventTypeFamily(type)] },
}))
