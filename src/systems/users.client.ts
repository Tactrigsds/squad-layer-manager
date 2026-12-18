import { queryOptions, useMutation, useQueries, useQuery } from '@tanstack/react-query'

import { createBatchLoader } from '@/lib/batch-loader'
import * as Obj from '@/lib/object-utils'
import * as ReactRx from '@/lib/react-rxjs'
import * as RSel from '@/lib/reselect'
import * as Rx from '@/lib/rxjs'
import type { Parts } from '@/lib/types'
import * as Zus from '@/lib/zustand'
import type * as USR from '@/models/users.models'
import * as RPC from '@/orpc.client'
import * as RBAC from '@/rbac.models'
import * as RbacClient from '@/systems/rbac.client'

export let loggedInUserId: bigint | undefined
export let loggedInUser: USR.User | undefined

/*
 * Users are cached one query per user, so every part of the app shows the same name. A response or stream that carries
 * users writes them in through stripParts, and lookups made while a render settles reach the server as one getUsers
 * call. A user invalidation refetches the users on screen, again as one call, and marks the rest for a refetch when
 * they are next read.
 */
const USER_CACHE_KEY = ['user-cache'] as const
RPC.queryClient.setQueryDefaults(USER_CACHE_KEY, { staleTime: Infinity, gcTime: Infinity })

const loadUser = createBatchLoader(async (ids: USR.UserId[]) => {
	const res = await RPC.orpc.users.getUsers.call(ids)
	return new Map(res.users.map((user) => [user.discordId, user]))
})

// null for an id SLM has no user for
export function userQueryOptions(id: USR.UserId | undefined) {
	return queryOptions({
		queryKey: [...USER_CACHE_KEY, id],
		queryFn: async (): Promise<USR.User | null> => (await loadUser(id!)) ?? null,
		enabled: id !== undefined,
		staleTime: Infinity,
		gcTime: Infinity,
	})
}

function cacheUsers(users: USR.User[]) {
	for (const user of users) RPC.queryClient.setQueryData(userQueryOptions(user.discordId).queryKey, user)
}

/** Removes `parts` from a server output in place, caching the users it carries. The output is fresh off the wire. */
export function stripParts<T extends Partial<Parts<Partial<USR.UserPart>>>>(withParts: T): Omit<T, 'parts'> {
	if (!withParts.parts) return withParts
	if (withParts.parts.users) cacheUsers(withParts.parts.users)
	delete withParts.parts
	return withParts
}

export function useUser(id: USR.UserId | null | undefined): USR.User | undefined {
	return useQuery(userQueryOptions(id ?? undefined)).data ?? undefined
}

export type UsersResult = { users: Map<USR.UserId, USR.User>; pending: boolean }

function combineUsers(results: { data: USR.User | null | undefined; isPending: boolean }[]): UsersResult {
	const users = new Map<USR.UserId, USR.User>()
	for (const result of results) if (result.data) users.set(result.data.discordId, result.data)
	return { users, pending: results.some((result) => result.isPending) }
}

export function useUsers(ids: Iterable<USR.UserId>): UsersResult {
	return useQueries({ queries: Array.from(ids, (id) => userQueryOptions(id)), combine: combineUsers })
}

// every user SLM has, for picking one
export function useAllUsers(): USR.User[] | undefined {
	return useQuery({
		queryKey: [...USER_CACHE_KEY, 'all'],
		queryFn: async () => {
			const res = await RPC.orpc.users.getUsers.call(undefined)
			cacheUsers(res.users)
			return res.users
		},
		// a user who signed in since the last fetch should be pickable
		staleTime: 0,
	}).data
}

export async function fetchUser(id: USR.UserId): Promise<USR.User | null> {
	return RPC.queryClient.fetchQuery(userQueryOptions(id))
}

export const loggedInUserQueryOptions = RPC.orpc.users.getLoggedInUser.queryOptions({
	queryFn: async () => {
		const user = await RPC.orpc.users.getLoggedInUser.call()
		cacheUsers([user])
		loggedInUserId = user.discordId
		loggedInUser = user
		return user
	},
	staleTime: Infinity,
})

// NOTE: this method of simulating perms will not work with actions that aren't validated client-side.
export function useLoggedInUser() {
	return Zus.useStore(loggedInUserQueryOptions, RbacClient.RbacStore, Sel.maybeLoggedInUser)
}

// suspends until the logged-in user is loaded instead of returning undefined
export function useSuspendableLoggedInUser() {
	return Zus.useStore_Susp(loggedInUserQueryOptions, RbacClient.RbacStore, Sel.loggedInUser)
}

export type Simulation = {
	disabledRoles: RBAC.Role[]
	addedRoles: RbacClient.SimulatableRole[]
	disabledPerms: RBAC.Permission[]
}

// the perms a simulation leaves the user with, before negations are recalculated. Added roles contribute perms the user
// already holds, so the only thing they change on their own is which roles a perm is attributed to.
export function simulatePerms(basePerms: RBAC.TracedPermission[], simulation: Simulation): RBAC.TracedPermission[] {
	const isRoleDisabled = (role: RBAC.Role) => simulation.disabledRoles.some((disabled) => Obj.deepEqual(role, disabled))

	const perms: RBAC.TracedPermission[] = basePerms.map((p) => ({ ...p, allowedByRoles: [...p.allowedByRoles] }))
	for (const added of simulation.addedRoles) {
		if (isRoleDisabled(added.role)) continue
		for (const perm of added.perms) {
			RBAC.addTracedPerms(perms, { ...perm, allowedByRoles: [...perm.allowedByRoles] })
		}
	}

	return perms.filter(
		(p) =>
			p.allowedByRoles.some((role) => !isRoleDisabled(role)) &&
			!simulation.disabledPerms.some((disabled) => RBAC.isSamePerm(disabled, p)),
	)
}

// resolves a user id to the name to show, outside of a hook (e.g. from a toast in an rx subscription)
export async function fetchDisplayName(id: USR.UserId, fallback = 'another user') {
	return (await fetchUser(id))?.displayName ?? fallback
}

export async function fetchLoggedInUser() {
	return RPC.queryClient.fetchQuery(loggedInUserQueryOptions)
}

export function invalidateLoggedInUser() {
	void RPC.queryClient.invalidateQueries({ queryKey: loggedInUserQueryOptions.queryKey })
}

// an event feed, not state: it stays silent until something actually invalidates, so it must not be given a
// first-emit guard (which would error the stream out of existence 15s after connecting)
const [_, userInvalidation$] = ReactRx.bind(
	'users.userInvalidation',
	RPC.observe('users.watchUserInvalidation', () => RPC.orpc.users.watchUserInvalidation.call()),
	{ firstEmitTimeoutMs: false },
)

// what a page needs to check the logged-in user's permissions
export function setupLoggedInUser() {
	userInvalidation$
		.pipe(
			Rx.switchMap(() => {
				// perms travel on this channel too (see users.server), so refresh the rbac-derived role lists
				// (getUserDefinedRoles / getSimulatableRoles) that getLoggedInUser's own refetch doesn't cover
				void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.rbac.key() })
				return Rx.from(
					Promise.all([
						RPC.queryClient.invalidateQueries({ queryKey: USER_CACHE_KEY }),
						RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.users.key() }),
					]),
				).pipe(
					Rx.catchError((err) => {
						console.error('failed to refetch invalidated users', err)
						return Rx.EMPTY
					}),
				)
			}),
		)
		.subscribe()
	// every suspending perms hook hangs on this one, so it starts before the first render rather than with it
	void RPC.queryClient.prefetchQuery(loggedInUserQueryOptions)
}

export function setup() {
	setupLoggedInUser()
	void RPC.queryClient.prefetchQuery(RPC.orpc.users.getMyLinkedSteamAccounts.queryOptions())
}

export function useMyLinkedSteamAccounts() {
	return useQuery(RPC.orpc.users.getMyLinkedSteamAccounts.queryOptions())
}

export function useUpdateLinkedSteamAccountsMutation() {
	return useMutation(
		RPC.orpc.users.updateLinkedSteamAccounts.mutationOptions({
			onSuccess: (res) => {
				if (res.code === 'ok') void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.users.getMyLinkedSteamAccounts.key() })
			},
		}),
	)
}

export function useBeginSteamLinkVerificationMutation() {
	return useMutation(RPC.orpc.users.beginSteamLinkVerification.mutationOptions({}))
}

// the link on one player's steam account. Behind users:manage-steam-links server-side, so callers gate the UI on
// the same permission rather than rendering a section that always errors.
export function useSteamAccountLink(steamId: string | undefined) {
	return useQuery(
		RPC.orpc.users.getSteamAccountLink.queryOptions({ input: { steamId: steamId ?? '' }, enabled: !!steamId, staleTime: 30_000 }),
	)
}

function invalidateSteamLinks() {
	void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.users.getSteamAccountLink.key() })
	void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.users.getMyLinkedSteamAccounts.key() })
}

export function useAssignSteamLinkMutation() {
	return useMutation(RPC.orpc.users.assignSteamLink.mutationOptions({ onSuccess: (res) => res.code === 'ok' && invalidateSteamLinks() }))
}

export function useRemoveSteamLinkMutation() {
	return useMutation(RPC.orpc.users.removeSteamLink.mutationOptions({ onSuccess: (res) => res.code === 'ok' && invalidateSteamLinks() }))
}

export namespace Sel {
	type Args = [user: RBAC.UserWithRbac, rbacStore: RbacClient.RbacStore]
	type MaybeArgs = [user: RBAC.UserWithRbac | undefined, rbacStore: RbacClient.RbacStore]

	export const loggedInUser = RSel.createSelector(
		[
			(user: RBAC.UserWithRbac) => user,
			(...[, rbac]: Args) => rbac.simulate,
			(...[, rbac]: Args) => rbac.disabledRoles,
			(...[, rbac]: Args) => rbac.addedRoles,
			(...[, rbac]: Args) => rbac.disabledPerms,
		],
		(user, simulate, disabledRoles, addedRoles, disabledPerms): RBAC.UserWithRbac => {
			if (!simulate) return user
			return {
				...user,
				perms: RBAC.recalculateNegations(simulatePerms(user.perms, { disabledRoles, addedRoles, disabledPerms })),
			}
		},
	)

	export function maybeLoggedInUser(...[user, rbacStore]: MaybeArgs) {
		return user && loggedInUser(user, rbacStore)
	}
}
