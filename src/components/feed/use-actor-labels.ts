import React from 'react'

import * as Zus from '@/lib/zustand'
import * as AppEvents from '@/models/app-events.models'
import type * as CHAT from '@/models/chat.models'
import type * as USR from '@/models/users.models'
import * as PluginsClient from '@/systems/plugins.client'
import * as UsersClient from '@/systems/users.client'

import type * as RC from './render-context'

/**
 * Display names for the actors the given events attribute work to, for a render ctx.
 *
 * The app-event rows are inert templates, so a row cannot fetch its own actor's name. The ids are collected
 * from the events up front and fetched in one batch where the ctx is built. The ctx's identity marks a built row
 * as stale.
 */
export function useActorLabels(events: readonly CHAT.EventEnriched[] | null | undefined): Pick<RC.RenderCtx, 'userLabel' | 'pluginName'> {
	// keyed on the ids themselves, not the events array: an append that brings no new actor must leave the
	// labels, and so the ctx, identical, or every row is rebuilt on every event
	const userIdsKey = React.useMemo(() => {
		const ids = new Set<USR.UserId>()
		for (const event of events ?? []) {
			if (event.type !== 'APP_EVENT') continue
			for (const id of AppEvents.iterAssocUserIds(event.appEvent)) ids.add(id)
		}
		return [...ids].join(',')
	}, [events])
	const userIds = React.useMemo(() => (userIdsKey === '' ? [] : userIdsKey.split(',').map((id) => BigInt(id) as USR.UserId)), [userIdsKey])

	const plugins = Zus.useStore(PluginsClient.Store, (s) => s.plugins)
	const users = UsersClient.useUsers(userIds).users

	return React.useMemo(() => {
		const pluginNames = new Map(plugins.map((p) => [p.id, p.name]))
		return {
			userLabel: (userId: USR.UserId) => users.get(userId)?.displayName,
			pluginName: (pluginId: string) => pluginNames.get(pluginId),
		}
	}, [users, plugins])
}
