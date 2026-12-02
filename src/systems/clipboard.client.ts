import { toast } from '@/lib/toast'
import * as APP_Msgs from '@/messages/app.messages'
import { tr } from '@/systems/messages.client'

// Writes `text` to the clipboard. `what` names it in a one-line receipt toast; a caller that confirms the copy in place
// omits it. A refused write always toasts an error. Resolves to whether the write succeeded.
//
// Safari refuses a write that starts after the click that asked for it has been handled, so text that has to be
// awaited is passed as the promise, not awaited first: the ClipboardItem starts the write at once and fills it later.
export async function copy(text: string | Promise<string>, what?: string): Promise<boolean> {
	try {
		if (typeof text === 'string') await navigator.clipboard.writeText(text)
		else {
			const blob = text.then((t) => new Blob([t], { type: 'text/plain' }))
			await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
		}
	} catch {
		toast.error(...tr.toast(APP_Msgs.copyFailed()))
		return false
	}
	if (what !== undefined) toast(...tr.toast(APP_Msgs.copiedToClipboard(what)))
	return true
}
