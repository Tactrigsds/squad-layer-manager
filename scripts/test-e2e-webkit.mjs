// Runs the webkit and iphone projects (see playwright.config.ts) through test-e2e.mjs. Extra args go to playwright.
//
// Playwright's WebKit build links against Ubuntu's libraries. When it cannot launch here, the browser runs in
// Playwright's own image instead, on the host network so it reaches the app on localhost, and the tests connect to it.

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import * as net from 'node:net'

import { repoRoot } from './nix-shell.mjs'

const PROJECTS = ['--project=webkit', '--project=iphone']

function run(command, args, env) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, ...env } })
		child.once('error', reject)
		child.once('exit', (code) => resolve(code ?? 1))
	})
}

async function webkitLaunches() {
	const { webkit } = await import('@playwright/test')
	try {
		const browser = await webkit.launch()
		await browser.close()
		return true
	} catch {
		return false
	}
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer()
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address()
			server.close(() => resolve(port))
		})
	})
}

// resolves once the server is listening, with its endpoint and a function that stops it
async function startDockerServer() {
	const version = createRequire(import.meta.url)('@playwright/test/package.json').version
	const port = await freePort()
	const name = `slm-pw-webkit-${process.pid}`
	const args = ['run', '--rm', '--name', name, '--network', 'host', '--init', '--ipc=host']
	args.push(`mcr.microsoft.com/playwright:v${version}-noble`)
	args.push('npx', '-y', `playwright@${version}`, 'run-server', '--port', String(port), '--host', '127.0.0.1')
	const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'inherit'] })
	const stop = () => new Promise((resolve) => spawn('docker', ['kill', name], { stdio: 'ignore' }).once('exit', resolve))
	const endpoint = await new Promise((resolve, reject) => {
		child.once('error', (error) => reject(new Error(`could not run docker: ${error.message}`)))
		child.once('exit', (code) => reject(new Error(`the playwright server container exited with ${code}`)))
		child.stdout.on('data', (chunk) => {
			const match = String(chunk).match(/Listening on (ws:\/\/\S+)/)
			if (match) resolve(match[1])
		})
	})
	return { endpoint, stop }
}

const args = [...PROJECTS, ...process.argv.slice(2)]
if (process.env.PW_WEBKIT_WS_ENDPOINT || (await webkitLaunches())) {
	process.exit(await run('node', ['scripts/test-e2e.mjs', ...args]))
}

console.log('WebKit cannot launch on this host, running it in docker')
const server = await startDockerServer()
let code = 1
try {
	code = await run('node', ['scripts/test-e2e.mjs', ...args], { PW_WEBKIT_WS_ENDPOINT: server.endpoint })
} finally {
	await server.stop()
}
process.exit(code)
