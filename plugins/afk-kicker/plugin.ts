import * as z from 'zod'

import * as ZU from 'slm/lib/zod-utils'
import { definePlugin } from 'slm/plugin'
import { Fields } from 'slm/plugin/fields'

export default definePlugin({
	id: 'afk-kicker',
	name: 'AFK Kicker',
	version: '1.2.0',
	apiVersion: '^7.0',
	description: 'Kicks AFK players when people are waiting in the queue, longest AFK first.',
	configSchema: z.object({
		// empty means no servers: kicking players is not something to start doing because a plugin was installed
		enabledServers: Fields.serverIds().prefault([]).describe('Servers the AFK kicker runs on. Empty runs on none.'),
		targetQueue: z
			.int()
			.prefault(0)
			.describe('How many players to leave waiting in the queue. A negative number keeps that many slots open instead.'),
		squadlessWindow: ZU.HumanTime.prefault('5m').describe(
			'Outside the gamemodes below, how long a player can stay out of a squad before they count as AFK',
		),
		idleWindow: ZU.HumanTime.prefault('15m').describe(
			'On the gamemodes below, how long a player can stay idle before they count as AFK. A player in a squad or in a vehicle is never idle.',
		),
		idleGamemodes: z
			.array(z.string())
			.prefault(['Seed', 'Training'])
			.describe('Gamemodes where players count as AFK for being idle rather than for being out of a squad'),
		connectGrace: ZU.HumanTime.prefault('2m').describe(
			'Extra time a player who has just connected gets before they count as AFK and are first warned',
		),
		graceWindow: ZU.HumanTime.prefault('5m').describe('How long an AFK player is warned before they can be kicked'),
		graceWarnInterval: ZU.HumanTime.prefault('30s').describe(
			'How often a player is warned during the grace window while the server is full',
		),
		graceWarning: Fields.multilineText()
			.prefault('You may be kicked to make room for other players if {{condition}} in {{time}}.')
			.describe('Warned to AFK players during the grace window while the server is full. Variables: {{condition}}, {{time}}'),
		warnInterval: ZU.HumanTime.prefault('1m').describe(
			'How often AFK players are warned after the grace window while the server is full',
		),
		warning: Fields.multilineText()
			.prefault('You are AFK because {{reason}}. You will be kicked if players are waiting to join.')
			.describe('Warned to AFK players while the server is full. Variables: {{reason}}'),
		finalWarning: Fields.multilineText()
			.prefault('You are AFK because {{reason}}. You will be kicked in {{seconds}} seconds.')
			.describe('Warned to a player just before they are kicked. Variables: {{reason}}, {{seconds}}'),
		kickReason: z.string().prefault('AFK while players were waiting to join').describe('Shown to a kicked player'),
	}),
})
