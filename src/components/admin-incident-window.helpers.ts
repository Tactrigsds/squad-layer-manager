import * as AINC_Msgs from '@/messages/admin-incidents.messages'
import type * as AINC from '@/models/admin-incidents.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import { DraggableWindowStore, openOrFocusWindow } from '@/systems/draggable-window.client'
import { tr } from '@/systems/messages.client'

export type AdminIncidentWindowProps = {
	incidentId: number
}

export function adminIncidentWindowId(props: AdminIncidentWindowProps) {
	return String(props.incidentId)
}

// An unpinned incident window gives way to the next one opened, so browsing a timeline does not pile them up. Pin one
// to keep it open beside the others.
export function openAdminIncidentWindow(props: AdminIncidentWindowProps, outletKey: unknown, anchor: HTMLElement | null) {
	const type = WINDOW_ID.enum['admin-incident']
	const store = DraggableWindowStore.getState()
	const id = adminIncidentWindowId(props)
	for (const w of store.windows) {
		if (w.type === type && w.id !== id && !w.isPinned) store.closeWindow(w.id)
	}
	openOrFocusWindow(type, props, outletKey, anchor)
}

// The incident in one line: its kind, then each reason with how often it was given
export function incidentText(incident: AINC.TimelineIncident): string {
	const parts = [tr.text(AINC_Msgs.kindNames[incident.kind])]
	const reasons = Object.entries(incident.reasons)
	for (const [reason, n] of reasons) parts.push(n > 1 ? `${reason} ${tr.text(AINC_Msgs.repeated(n))}` : reason)
	if (reasons.length === 0 && incident.actionCount > 1) parts.push(tr.text(AINC_Msgs.repeated(incident.actionCount)))
	if (incident.kind === 'message' && incident.actions[0]?.text) parts.push(`"${incident.actions[0].text}"`)
	return parts.join(' ')
}
