import * as Icons from 'lucide-react'

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import * as RBAC_Msgs from '@/messages/rbac.messages'
import { tr } from '@/systems/messages.client'

export function RedactionNotice() {
	const label = tr.text(RBAC_Msgs.eventsMayBeRedacted())
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span role="img" aria-label={label} data-redaction-notice="" className="inline-flex shrink-0">
					<Icons.TriangleAlert className="h-3.5 w-3.5 text-warn" />
				</span>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	)
}
