import { type Kit, ROLES_BY_KIT } from '@/models/kit-icons.gen'
import * as SM from '@/models/squad.models'

export type { Kit }

const KIT_BY_ROLE = new Map<string, Kit>()
// for a role the extraction never saw: a new faction's, a renamed variant's, or one recorded deduped before SLM
// kept full role names. Each name takes the kit most of its roles draw, which drops only the optic variants.
const KIT_BY_ROLE_NAME = new Map<string, Kit>()
{
	const counts = new Map<string, Map<Kit, number>>()
	for (const [kit, roles] of Object.entries(ROLES_BY_KIT) as [Kit, string][]) {
		for (const role of roles.split(' ')) {
			KIT_BY_ROLE.set(role, kit)
			const name = SM.toDedupedRoleName(role)
			const byKit = counts.get(name) ?? new Map<Kit, number>()
			byKit.set(kit, (byKit.get(kit) ?? 0) + 1)
			counts.set(name, byKit)
		}
	}
	for (const [name, byKit] of counts) {
		let best: Kit | undefined
		for (const [kit, count] of byKit) if (best === undefined || count > byKit.get(best)!) best = kit
		KIT_BY_ROLE_NAME.set(name, best!)
	}
}

// undefined for an empty role, and for a role whose name no base game role shares
export function kitOf(role: string | undefined): Kit | undefined {
	if (!role) return undefined
	return KIT_BY_ROLE.get(role) ?? KIT_BY_ROLE_NAME.get(SM.toDedupedRoleName(role))
}
