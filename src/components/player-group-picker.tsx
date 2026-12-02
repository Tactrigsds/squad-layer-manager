import ComboBox from '@/components/combo-box/combo-box'
import type { ComboBoxOption } from '@/components/combo-box/combo-box'
import ComboBoxMulti from '@/components/combo-box/combo-box-multi'
import * as Zus from '@/lib/zustand'
import * as HistoryMsgs from '@/messages/history.messages'
import * as PG from '@/models/player-groupings.models'
import { useOrgFlags } from '@/systems/battlemetrics.client'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'

// A configured grouping and any of its groups, picked as one value. The party grouping is not offered: history
// filters on the group index, which holds only configured groupings (player-groups.server.ts).
export default function PlayerGroupPicker(props: {
	grouping: string | undefined
	groups: string[]
	onChange: (grouping: string | undefined, groups: string[]) => void
	className?: string
}) {
	const playerGroupings = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.playerGroupings) ?? PG.EMPTY_PLAYER_GROUPINGS
	const orgFlags = useOrgFlags()
	const groupingIds = PG.getGroupingIds(playerGroupings).filter((id) => id !== PG.PARTY_GROUPING_ID)
	const grouping = props.grouping !== undefined ? playerGroupings[props.grouping] : undefined
	const groupOptions: ComboBoxOption<string>[] = grouping
		? PG.getGroupNames(grouping).map((group) => ({
				value: group,
				chipLabel: group,
				label: <GroupLabel name={group} color={PG.getGroupColor(grouping, group, orgFlags)} />,
			}))
		: []
	return (
		<div className={props.className ?? 'flex min-w-0 flex-col gap-1'}>
			<ComboBox
				title={tr.text(HistoryMsgs.selectGrouping())}
				allowEmpty
				className="w-full"
				value={props.grouping}
				options={groupingIds}
				onSelect={(id) => props.onChange(id ?? undefined, [])}
			/>
			{props.grouping !== undefined && (
				<ComboBoxMulti
					title={tr.text(HistoryMsgs.fieldGroups())}
					emptyLabel={tr.text(HistoryMsgs.anyOption())}
					className="w-full"
					chipDisplay
					values={props.groups}
					options={groupOptions}
					onSelect={(update) => props.onChange(props.grouping, typeof update === 'function' ? update(props.groups) : update)}
				/>
			)}
		</div>
	)
}

export function GroupLabel(props: { name: string; color: string }) {
	return (
		<span className="inline-flex min-w-0 items-center gap-1.5">
			<span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: props.color }} />
			<span className="truncate">{props.name}</span>
		</span>
	)
}
