import { Hono, Next } from 'hono';
import { cors } from 'hono/cors';
import { getState, setState, deleteState, listStates } from './stateManager';
import type { StateDetail } from './stateManager';
import {
	getBackupReceipt,
	isHistoryKey,
	migrateHistory,
	parseBackupReceiptBody,
	storeBackupReceipt,
	summarizeBackupReceipt,
} from './stateHistory';
import { acquireLock, releaseLock, getLockInfo } from './lockManager';
import { projectAuth, combinedAuth, adminOnly, requireBootstrapToken } from './authMiddleware';
import { listUsers, addUser, updateUser, deleteUser, initAdminUser } from './userManager';
import { getRetention, parseRetentionUpdate, setRetention } from './configManager';
import { Env, AuthContext, isAdmin } from './types';
import { logger } from './logger';
import { isValidProjectName, sanitizePath } from './utils';
import { telemetryMiddleware } from './telemetry';

const app = new Hono<{ Bindings: Env }>();
// Telemetry must be first so it also covers CORS preflight and auth failures.
app.use('*', telemetryMiddleware);
app.use('*', cors());

const terraformGroup = new Hono<{ Bindings: Env }>();
// Authenticate and authorize only the project-scoped terraform routes. Applying
// this at '*' would also run it for every other /api/v1/* request, because the
// group is mounted under /api/v1.
terraformGroup.use('/states/*', combinedAuth, projectAuth);
terraformGroup.use('/lock/*', combinedAuth, projectAuth);
terraformGroup.use('/unlock/*', combinedAuth, projectAuth);

// Helper function to get project name and state path
const getProjectAndStatePath = (c: AuthContext, prefix: string) => {
	const projectName = c.req.param('projectName') ?? '';
	const statePath = c.req.path.split(`/${prefix}/${projectName}/`)[1] ?? '';
	return { projectName, statePath };
};

// Rejects a state or lock path that storage cannot use safely. Checked on the
// sanitised key, the one storage actually uses (sanitizePath turns "\\" into "/"
// and drops "." and ".."). An empty path would make the key the bare project name,
// a prefix of sibling projects such as "<project>.history"; writes and deletes may
// never touch the worker-only history namespace.
const rejectStatePath = (c: AuthContext, projectName: string, statePath: string, write: boolean): Response | null => {
	if (sanitizePath(statePath) === '') {
		return c.json({ error: 'Invalid state path' }, 400);
	}
	if (write && isHistoryKey(sanitizePath(`${projectName}/${statePath}`))) {
		return c.json({ error: 'Reserved state path' }, 400);
	}
	return null;
};

// Terraform state routes
terraformGroup.get('/states', async (c: AuthContext) => {
	logger.debug('Entering /states route handler');
	try {
		const project = c.req.query('project');
		if (project !== undefined && !isValidProjectName(project)) {
			return c.json({ error: 'Invalid project name' }, 400);
		}
		const detail = c.req.query('detail') === '1';
		const user = c.get('user');
		c.get('telemetry')?.count('tsm.states.list', 1, {
			detail: detail ? 'yes' : 'no',
			scope: project === undefined ? 'all' : 'project',
		});
		const states = await listStates(c, project, detail);
		logger.debug('listStates result:', states);
		// Scope by role, like projectAuth does; the project string "all" alone
		// grants nothing.
		if (isAdmin(user)) {
			return c.json(states);
		} else if (detail) {
			const filteredStates = (states as StateDetail[]).filter((state) => state.key.startsWith(`${user.project}/`));
			return c.json(filteredStates);
		} else {
			const filteredStates = (states as string[]).filter((state) => state.startsWith(`${user.project}/`));
			return c.json(filteredStates);
		}
	} catch (error) {
		logger.error('Error in /states route:', error);
		return c.json({ error: 'Internal server error' }, 500);
	}
});

terraformGroup.get('/states/:projectName/*', async (c: AuthContext) => {
	const { projectName, statePath } = getProjectAndStatePath(c, 'states');
	const rejected = rejectStatePath(c, projectName, statePath, false);
	if (rejected) return rejected;
	logger.debug(`Getting state for project: ${projectName}, state path: ${statePath}`);
	return await getState(projectName, statePath, c.env, { telemetry: c.get('telemetry') });
});

terraformGroup.post('/states/:projectName/*', async (c: AuthContext) => {
	const { projectName, statePath } = getProjectAndStatePath(c, 'states');
	// The history namespace is written by the worker only. Reject before the
	// request body is read or any object is touched.
	const rejected = rejectStatePath(c, projectName, statePath, true);
	if (rejected) return rejected;
	// Stream the request body straight to R2 instead of buffering with .text().
	return await setState(projectName, statePath, c.req.raw.body, c.env, {
		telemetry: c.get('telemetry'),
		contentLength: c.req.header('Content-Length'),
	});
});

terraformGroup.delete('/states/:projectName/*', async (c: AuthContext) => {
	const { projectName, statePath } = getProjectAndStatePath(c, 'states');
	const rejected = rejectStatePath(c, projectName, statePath, true);
	if (rejected) return rejected;
	return await deleteState(projectName, statePath, c.env);
});

// Lock routes
const handleLock = async (c: AuthContext, action: 'acquire' | 'release') => {
	const { projectName, statePath } = getProjectAndStatePath(c, 'lock');
	const rejected = rejectStatePath(c, projectName, statePath, false);
	if (rejected) return rejected;
	logger.debug(`${action === 'acquire' ? 'Acquiring' : 'Releasing'} lock for project: ${projectName}, state path: ${statePath}`);
	let body;
	try {
		body = await c.req.json();
	} catch (error) {
		logger.debug(`No JSON body provided for lock ${action}. Using empty object.`);
		body = {};
	}
	return action === 'acquire'
		? await acquireLock(projectName, statePath, body, c.env)
		: await releaseLock(projectName, statePath, body, c.env);
};

terraformGroup.post('/lock/:projectName/*', (c: AuthContext) => handleLock(c, 'acquire'));
terraformGroup.delete('/lock/:projectName/*', (c: AuthContext) => handleLock(c, 'release'));
terraformGroup.get('/lock/:projectName/*', async (c: AuthContext) => {
	const { projectName, statePath } = getProjectAndStatePath(c, 'lock');
	const rejected = rejectStatePath(c, projectName, statePath, false);
	if (rejected) return rejected;
	logger.debug(`Getting lock info for project: ${projectName}, state path: ${statePath}`);
	return await getLockInfo(projectName, statePath, c.env);
});

terraformGroup.on(['LOCK', 'UNLOCK'], '/lock/:projectName/*', async (c: AuthContext) => {
	return handleLock(c, c.req.method === 'LOCK' ? 'acquire' : 'release');
});

// Compatibility aliases: some generated root.hcl files use /unlock/ as the
// unlock_address. Terraform issues the configured method (POST/DELETE/UNLOCK)
// against it, so route all of them to the release handler. Without this, those
// projects can never release a lock and get stuck permanently.
const handleUnlockAlias = async (c: AuthContext) => {
	const projectName = c.req.param('projectName') ?? '';
	const statePath = c.req.path.split(`/unlock/${projectName}/`)[1] ?? '';
	const rejected = rejectStatePath(c, projectName, statePath, false);
	if (rejected) return rejected;
	logger.debug(`Releasing lock via /unlock/ alias for project: ${projectName}, state path: ${statePath}`);
	let body;
	try {
		body = await c.req.json();
	} catch (error) {
		body = {};
	}
	return await releaseLock(projectName, statePath, body, c.env);
};
terraformGroup.post('/unlock/:projectName/*', handleUnlockAlias);
terraformGroup.delete('/unlock/:projectName/*', handleUnlockAlias);
terraformGroup.on(['LOCK', 'UNLOCK'], '/unlock/:projectName/*', handleUnlockAlias);

app.route('/api/v1', terraformGroup);

// User management routes
const usersGroup = new Hono<{ Bindings: Env }>();
const logUserManagementRoute = async (c: AuthContext, next: Next) => {
	logger.debug(`Accessing user management route: ${c.req.method} ${c.req.path}`);
	await next();
};
usersGroup.use('/users/*', combinedAuth, logUserManagementRoute);
usersGroup.get('/users', (c: AuthContext) => {
	const user = c.get('user');
	return listUsers(c);
});
usersGroup.post('/users', (c: AuthContext) => addUser(c));
usersGroup.put('/users/:username', (c: AuthContext) => updateUser(c));
usersGroup.delete('/users/:username', (c: AuthContext) => deleteUser(c));

app.route('/api/v1', usersGroup);

import { createStatesBackup, createUsersBackupZip } from './backupManager';

// Configuration routes
const configGroup = new Hono<{ Bindings: Env }>();
// The retention policy lives in the D1 config table, one row per rule.
configGroup.use('/config/retention', combinedAuth, adminOnly, async (c, next) => {
	logger.debug(`Accessing retention configuration route: ${c.req.method} ${c.req.path}`);
	await next();
});
configGroup.get('/config/retention', async (c) => {
	const policy = await getRetention(c.env);
	return c.json(policy);
});
configGroup.post('/config/retention', async (c) => {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid retention' }, 400);
	}
	const update = parseRetentionUpdate(body);
	if (!update) {
		return c.json({ error: 'Invalid retention' }, 400);
	}
	try {
		const current = await getRetention(c.env);
		const merged = { ...current, ...update };
		if (Object.values(merged).every((value) => value === 0)) {
			return c.json({ error: 'Invalid retention' }, 400);
		}
		await setRetention(update, c.env);
		return c.json({ message: 'Retention updated successfully' }, 200);
	} catch (error) {
		logger.error('Error updating retention policy:', error);
		return c.json({ error: 'Error updating retention policy' }, 500);
	}
});

app.route('/api/v1', configGroup);

// Backup routes
const backupGroup = new Hono<{ Bindings: Env }>();
backupGroup.use('/backup/*', combinedAuth, adminOnly, async (c, next) => {
	logger.debug(`Accessing backup route: ${c.req.method} ${c.req.path}`);
	await next();
});
backupGroup.get('/backup/states', async (c: AuthContext) => {
	const project = c.req.query('project');
	if (project !== undefined && !isValidProjectName(project)) {
		return c.json({ error: 'Invalid project name' }, 400);
	}
	return await createStatesBackup(c.env, { project, telemetry: c.get('telemetry') });
});
backupGroup.get('/backup/users', async (c) => await createUsersBackupZip(c.env));

app.route('/api/v1', backupGroup);

// Maintenance routes
const maintenanceGroup = new Hono<{ Bindings: Env }>();
maintenanceGroup.use('/maintenance/*', combinedAuth, adminOnly, async (c, next) => {
	logger.debug(`Accessing maintenance route: ${c.req.method} ${c.req.path}`);
	await next();
});

// One-time migration of the legacy ".N" version objects into immutable history
// keys. Batched so one request stays inside the R2 operation budget.
maintenanceGroup.post('/maintenance/history-migration', async (c: AuthContext) => {
	const rawLimit = c.req.query('limit');
	let limit = 50;
	if (rawLimit !== undefined) {
		if (!/^[0-9]+$/.test(rawLimit)) {
			return c.json({ error: 'Invalid limit' }, 400);
		}
		limit = Number(rawLimit);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
			return c.json({ error: 'Invalid limit' }, 400);
		}
	}
	try {
		// No receipt means no proof that the legacy objects were backed up, so
		// the migration must not touch R2 at all.
		const receipt = await getBackupReceipt(c.env.DB);
		if (!receipt) {
			return c.json({ error: 'Backup required' }, 409);
		}
		const result = await migrateHistory(c.env.BUCKET, limit, receipt, c.get('telemetry'));
		return c.json(result);
	} catch (error) {
		logger.error('Error migrating state history:', error);
		return c.json({ error: 'Error migrating state history' }, 500);
	}
});

// The newest successful `tsm-admin state download` records which objects it
// stored. The migration only moves keys covered by this receipt.
maintenanceGroup.post('/maintenance/backup-receipt', async (c: AuthContext) => {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid backup receipt' }, 400);
	}
	const keys = parseBackupReceiptBody(body);
	if (!keys) {
		return c.json({ error: 'Invalid backup receipt' }, 400);
	}
	try {
		const receipt = await storeBackupReceipt(c.env.DB, keys);
		return c.json(summarizeBackupReceipt(receipt), 200);
	} catch (error) {
		logger.error('Error storing the backup receipt:', error);
		return c.json({ error: 'Error storing the backup receipt' }, 500);
	}
});

maintenanceGroup.get('/maintenance/backup-receipt', async (c: AuthContext) => {
	try {
		const receipt = await getBackupReceipt(c.env.DB);
		if (!receipt) {
			return c.json({ error: 'No backup receipt' }, 404);
		}
		return c.json(summarizeBackupReceipt(receipt));
	} catch (error) {
		logger.error('Error reading the backup receipt:', error);
		return c.json({ error: 'Error reading the backup receipt' }, 500);
	}
});

app.route('/api/v1', maintenanceGroup);

// Initial admin user creation route. Only the deployment owner's Bearer AUTH_TOKEN may call it.
app.post('/config/init', requireBootstrapToken, initAdminUser);

import { ExportedHandler } from '@cloudflare/workers-types';

export default {
	fetch: app.fetch.bind(app),
	routes: app.routes,
} as unknown as ExportedHandler<Env>;

export type { Env };
