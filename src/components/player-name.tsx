// the feed's static-render calls this directly, so the react compiler must not inject its memo-cache hook
'use no memo'

import { cn } from '@/lib/utils'

// An in-game name with its clan tag in a lighter weight than the name. `tag` is the leading part of `username` that is
// the tag, when it is known. tagClassName is the tag's weight, for a name set in something lighter than bold.
export function PlayerName(props: { username: string; tag?: string | null; tagClassName?: string }) {
	const { username, tag } = props
	if (!tag || !username.startsWith(tag)) return username
	return (
		<>
			<span className={cn('font-normal', props.tagClassName)}>{tag}</span> {username.slice(tag.length).trimStart()}
		</>
	)
}
