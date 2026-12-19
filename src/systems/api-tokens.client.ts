import { useMutation, useQuery } from '@tanstack/react-query'

import * as RPC from '@/orpc.client'

export function useMyTokens() {
	return useQuery(RPC.orpc.apiTokens.list.queryOptions())
}

function invalidateMyTokens() {
	void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.apiTokens.list.key() })
}

export function useCreateTokenMutation() {
	return useMutation(RPC.orpc.apiTokens.create.mutationOptions({ onSuccess: invalidateMyTokens }))
}

export function useRevokeTokenMutation() {
	return useMutation(RPC.orpc.apiTokens.revoke.mutationOptions({ onSuccess: invalidateMyTokens }))
}

export function useUpdateAccessMutation() {
	return useMutation(RPC.orpc.apiTokens.updateAccess.mutationOptions({ onSuccess: invalidateMyTokens }))
}

export function useRevokeGrantMutation() {
	return useMutation(RPC.orpc.apiTokens.revokeGrant.mutationOptions({ onSuccess: invalidateMyTokens }))
}
