// OS-level confinement for the AGY-only Remote.
//
// Native ACP permission requests and --sandbox must not be treated as a
// verified read-only filesystem boundary. Optional external confinement uses
// bubblewrap; it is never silently substituted for a user's approval:
//   read-only       -> root read-only, workspace read-only, AGY state + tmp writable
//   workspace-write -> root read-only, workspace writable, AGY state + tmp writable
// Full access is the only mode that skips bubblewrap and the native `--sandbox`
// flag; it uses the official `--dangerously-skip-permissions` and requires an
// explicit owner confirmation.
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

export const AGY_PERMISSION_PRESETS = Object.freeze([
	{ id: 'read-only', name: 'Read Only', description: 'Workspace and host files read-only; AGY state and temporary files remain writable. Requires bubblewrap.' },
	{ id: 'workspace-write', name: 'Workspace Write', description: 'Native AGY sandbox and approval requests; filesystem confinement is available with the external sandbox.' },
	{ id: 'danger-full-access', name: 'Full access', description: 'Full file access without approval prompts.' },
]);

export const AGY_PERMISSION_IDS = Object.freeze(AGY_PERMISSION_PRESETS.map((preset) => preset.id));

export function isValidPermissionPreset(value) {
	return typeof value === 'string' && AGY_PERMISSION_IDS.includes(value);
}

export function permissionCatalog(sandbox = {}) {
	return AGY_PERMISSION_PRESETS.filter(p => p.id !== 'read-only' || sandbox.enabled === true).map(({ id, name, description }) => ({ id, name, description }));
}

/** Official ACP child arguments. Full access is the only mode that removes --sandbox. */
export function agyAcpArgs({ geminiDir, appDataDir, logFile, permissionPreset = 'workspace-write', agent, ideMcpPort } = {}) {
	if (!isValidPermissionPreset(permissionPreset)) throw new Error('agy-permission-preset-unknown');
	const full = permissionPreset === 'danger-full-access';
	return [
		'acp',
		'--stdio',
		...(full ? ['--dangerously-skip-permissions'] : ['--sandbox']),
		'--disable-telemetry',
		...(agent ? ['--agent', agent] : []),
		...(geminiDir ? ['--gemini-dir', geminiDir] : []),
		...(appDataDir ? ['--app-data-dir', appDataDir] : []),
		...(ideMcpPort ? ['--ide-mcp-port', String(ideMcpPort)] : []),
		...(logFile ? ['--log-file', logFile] : []),
	];
}

/** Resolve bwrap from an absolute path or PATH without invoking a shell. */
export function resolveBwrap(configured) {
	const candidate = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : (process.env.AGY_BWRAP || 'bwrap');
	if (candidate.includes('/')) {
		if (!isAbsolute(candidate)) return undefined;
		try { accessSync(candidate, constants.X_OK); return candidate; } catch { return undefined; }
	}
	for (const directory of String(process.env.PATH ?? '').split(delimiter)) {
		if (!directory) continue;
		const path = join(directory, candidate);
		try { accessSync(path, constants.X_OK); return path; } catch { /* next */ }
	}
	return undefined;
}

/**
 * Build a bubblewrap command that runs the official AGY binary with a real
 * file-system boundary. The state directory must stay writable so AGY can
 * persist its own native conversation; /tmp is an isolated tmpfs.
 */
export function buildBwrapArgs({ executable, acpArgs, cwd, geminiDir, permissionPreset, bwrapExecutable, extraWritable = [] }) {
	if (!isAbsolute(executable) || !isAbsolute(cwd)) throw new Error('agy-sandbox-invalid-path');
	if (!isValidPermissionPreset(permissionPreset) || permissionPreset === 'danger-full-access') throw new Error('agy-sandbox-invalid-preset');
	const stateRoot = geminiDir || join(homedir(), '.gemini');
	if (!isAbsolute(stateRoot)) throw new Error('agy-sandbox-invalid-state');
	if (!existsSync(stateRoot)) throw new Error('agy-sandbox-state-missing');
	const args = [
		'--ro-bind', '/', '/',
		'--dev', '/dev',
		'--proc', '/proc',
		'--tmpfs', '/tmp',
		'--bind', stateRoot, stateRoot,
	];
	const runtime = process.env.XDG_RUNTIME_DIR;
	if (runtime && isAbsolute(runtime) && existsSync(runtime)) args.push('--bind', runtime, runtime);
	// Workspace mount comes after the root bind so it overrides the read-only root.
	if (permissionPreset === 'workspace-write') args.push('--bind', cwd, cwd);
	else args.push('--ro-bind', cwd, cwd);
	for (const path of extraWritable) {
		if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path)) continue;
		args.push('--bind', path, path);
	}
	args.push('--share-net', '--die-with-parent', '--', executable, ...acpArgs);
	return args;
}
