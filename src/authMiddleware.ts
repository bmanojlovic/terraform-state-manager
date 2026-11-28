import { Context, Next } from 'hono';
import { Env, User, AuthContext, isAdmin } from './types';
import { verifyPassword, constantTimeEqual } from './utils';
import { isGlobalEndpoint } from './constants';
import { logger } from './logger';

// Helper function to handle unauthorized requests
async function handleUnauthorized(c: AuthContext, message: string): Promise<Response> {
	logger.debug(message);
	return c.json({ error: 'Unauthorized' }, 401);
}

// Single place that checks a "Bearer <token>" header against the AUTH_TOKEN secret.
async function digestToken(token: string): Promise<Uint8Array> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
	return new Uint8Array(digest);
}

async function isValidBearerToken(authHeader: string, env: Env): Promise<boolean> {
	// An unset or empty secret must never match an empty "Bearer " header.
	if (!env.AUTH_TOKEN) return false;
	const token = authHeader.split(' ')[1] ?? '';
	const [presentedDigest, expectedDigest] = await Promise.all([digestToken(token), digestToken(env.AUTH_TOKEN)]);
	return constantTimeEqual(presentedDigest, expectedDigest);
}

// Middleware for combined Bearer and Basic authentication
export async function combinedAuth(c: AuthContext, next: Next) {
	const authHeader = c.req.header('Authorization');

	if (!authHeader) {
		return handleUnauthorized(c, 'Missing Authorization header');
	}

	try {
		if (authHeader.startsWith('Bearer ')) {
			if (!(await isValidBearerToken(authHeader, c.env))) {
				return handleUnauthorized(c, 'Invalid Bearer token');
			}
			c.set('user', { username: 'admin', project: 'all', role: 'admin' });
		} else if (authHeader.startsWith('Basic ')) {
			let decoded: string;
			try {
				decoded = atob(authHeader.slice('Basic '.length));
			} catch {
				return handleUnauthorized(c, 'Invalid Basic credentials encoding');
			}

			const separator = decoded.indexOf(':');
			if (separator === -1) {
				return handleUnauthorized(c, 'Invalid Basic credentials format');
			}

			const username = decoded.slice(0, separator);
			const password = decoded.slice(separator + 1);
			const user = await c.env.DB.prepare('SELECT * FROM auth WHERE username = ?')
				.bind(username)
				.first<{ username: string; password: string; project: string; role: string }>();

			if (!user || !(await verifyPassword(password, user.password))) {
				return handleUnauthorized(c, `Authentication failed for user: ${username}`);
			}

			await c.env.DB.prepare('UPDATE auth SET last_login = CURRENT_TIMESTAMP WHERE username = ?').bind(username).run();

			c.set('user', { username: user.username, project: user.project, role: user.role });
		} else {
			return handleUnauthorized(c, 'Invalid Authorization header format');
		}

		await next();
	} catch (error) {
		logger.error('Error in authentication:', error);
		return handleUnauthorized(c, 'Internal server error during authentication');
	}
}

// Middleware for bootstrap routes (initial admin creation).
// Only the deployment owner's Bearer AUTH_TOKEN is accepted. Basic credentials are
// rejected with 403 even when the user is an admin, because admins create users
// through POST /api/v1/users instead.
export async function requireBootstrapToken(c: AuthContext, next: Next) {
	const authHeader = c.req.header('Authorization');

	if (!authHeader) {
		return handleUnauthorized(c, 'Missing Authorization header');
	}

	if (authHeader.startsWith('Bearer ')) {
		if (!(await isValidBearerToken(authHeader, c.env))) {
			return handleUnauthorized(c, 'Invalid Bearer token');
		}
		await next();
		return;
	}

	if (authHeader.startsWith('Basic ')) {
		logger.debug('Basic authentication is not allowed for bootstrap routes');
		return c.json({ error: 'Forbidden' }, 403);
	}

	return handleUnauthorized(c, 'Invalid Authorization header format');
}

// Middleware for admin-only routes. It must run after combinedAuth so that
// c.get('user') is already populated.
export async function adminOnly(c: AuthContext, next: Next) {
	const user = c.get('user');

	if (!user) {
		logger.debug('User object not found in context');
		return c.json({ error: 'Unauthorized' }, 401);
	}

	if (!isAdmin(user)) {
		logger.debug(`User ${user.username} is not an admin`);
		return c.json({ error: 'Forbidden' }, 403);
	}

	await next();
}

// Middleware for project-based authorization
export async function projectAuth(c: AuthContext, next: Next) {
	const user = c.get('user');

	if (!user) {
		logger.debug('User object not found in context');
		return c.json({ error: 'Unauthorized' }, 401);
	}

	const url = new URL(c.req.url);
	const pathParts = url.pathname.split('/');
	let projectName = pathParts[4]; // URL structure: /api/v1/<route>/<projectName>/<statePath>, route is states, lock or unlock
	const statePath = pathParts.slice(5).join('/');

	logger.debug(`projectAuth - User: ${user.username}, Project: ${projectName || 'undefined'}, State: ${statePath || 'undefined'}`);

	if (user.role === 'admin') {
		logger.debug(`User ${user.username} has admin access`);
		await next();
		return;
	}

	if (isGlobalEndpoint(url.pathname)) {
		logger.debug(`User ${user.username} accessing global endpoint`);
		await next();
		return;
	}

	if (!projectName) {
		logger.debug(`No projectName found in URL for user: ${user.username}`);
		return c.json({ error: 'Bad Request: Missing project name' }, 400);
	}

	// Route handlers read the project from Hono's c.req.param('projectName'),
	// which is percent-decoded. Decode the raw path segment the same way so
	// both see the same project name (for example bet%61 -> beta).
	try {
		projectName = decodeURIComponent(projectName);
	} catch {
		logger.debug(`Malformed projectName in URL for user: ${user.username}`);
		return c.json({ error: 'Bad Request: Malformed project name' }, 400);
	}

	if (user.project !== projectName) {
		logger.debug(`User ${user.username} not authorized for project: ${projectName}`);
		return c.json({ error: 'Forbidden' }, 403);
	}

	logger.debug(`User ${user.username} authorized for project: ${projectName}, state path: ${statePath || 'N/A'}`);
	await next();
}
