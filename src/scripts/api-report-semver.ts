import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'

// The semver floor shared by the API reports (plugin-api-report.ts, exposed-api-report.ts). A report is markdown with an
// `api-version: x.y.z` line, `## section` headings and one `` - `name` — description `` line per entry.
//   - any entry added, removed or changed -> the version has to be greater than the baseline's
//   - any entry removed                   -> the bump has to be breaking

type Parsed = { version: number[]; entries: Map<string, string> }

export function parseReport(content: string, normalize: (description: string) => string = (d) => d): Parsed {
	const versionMatch = /^api-version: (\d+)\.(\d+)\.(\d+)$/m.exec(content)
	if (!versionMatch) throw new Error('report has no api-version header')
	const entries = new Map<string, string>()
	let section = ''
	for (const line of content.split('\n')) {
		const heading = /^## (.+)$/.exec(line)
		if (heading) section = heading[1]
		const entry = /^- `([^`]+)` — (.*)$/.exec(line)
		if (entry) entries.set(`${section} :: ${entry[1]}`, normalize(entry[2]))
	}
	return { version: versionMatch.slice(1, 4).map(Number), entries }
}

function classify(oldR: Parsed, newR: Parsed): 'none' | 'changed' | 'removed' {
	for (const key of oldR.entries.keys()) {
		if (!newR.entries.has(key)) return 'removed'
	}
	for (const [key, value] of newR.entries) {
		if (oldR.entries.get(key) !== value) return 'changed'
	}
	return 'none'
}

// lexicographic, so the first differing component decides
function greater(a: number[], b: number[]): boolean {
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return a[i] > b[i]
	}
	return false
}

/** The bump `newR` is missing against `oldR`, with the baseline's version, or null when it has the bump it needs. */
export function missingBump(oldR: Parsed, newR: Parsed): { needs: 'any' | 'major'; from: string } | null {
	const change = classify(oldR, newR)
	if (change === 'none') return null
	const from = oldR.version.join('.')
	if (change === 'changed') return greater(newR.version, oldR.version) ? null : { needs: 'any', from }
	return newR.version[0] > oldR.version[0] ? null : { needs: 'major', from }
}

/** origin/main's copy of the report at `relPath`, which is the released baseline. The disk copy covers a branch's first generation. */
export function baseline(repoRoot: string, relPath: string, diskPath: string): string | null {
	try {
		return execFileSync('git', ['show', `origin/main:${relPath}`], {
			cwd: repoRoot,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
	} catch {
		return fs.existsSync(diskPath) ? fs.readFileSync(diskPath, 'utf8') : null
	}
}
