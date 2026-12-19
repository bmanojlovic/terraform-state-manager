import { Env, AuthContext, isAdmin } from './types';
import { hashPassword, isValidProjectName } from './utils';
import { logger } from './logger';

// The existing CLI, README and tests use developer for normal project users.
const ALLOWED_ROLES = new Set(['admin', 'user', 'developer']);

const isNonEmptyString = (value: unknown): value is string =>
	typeof value === 'string' && value.trim() !== '';

// Why a project/role pair cannot be assigned, or null. The project is one path
// segment that cannot reach the history namespace of another project's keys
// (a project "x.history" would sit under the history prefix of a state "x").
// "all" is the admin marker: for any other role it would read like global access.
function assignmentError(project: string, role: string): string | null {
	if (!ALLOWED_ROLES.has(role)) return 'Invalid role';
	if (!isValidProjectName(project) || project.includes('.history')) return 'Invalid project name';
	if (project === 'all' && role !== 'admin') return 'Project "all" requires role admin';
	return null;
}

// Helper functions
async function checkUserExists(env: Env, username: string): Promise<boolean> {
	const existingUser = await env.DB.prepare('SELECT username FROM auth WHERE username = ?').bind(username).first();
	return !!existingUser;
}

async function fetchAllUsers(env: Env): Promise<any[]> {
	const users = await env.DB.prepare('SELECT username, project, role, last_login, created_at, updated_at FROM auth').all();
	return users.results;
}

// User management functions
export async function listUsers(c: AuthContext) {
	try {
		const currentUser = c.get('user');
		if (isAdmin(currentUser)) {
			const users = await fetchAllUsers(c.env);
			return c.json(users);
		} else {
			const user = await c.env.DB.prepare('SELECT username, project, role, last_login, created_at, updated_at FROM auth WHERE username = ?')
				.bind(currentUser.username)
				.first();
			return c.json(user ? [user] : []);
		}
	} catch (error) {
		logger.error('Error fetching users:', error);
		return c.json({ error: 'Error fetching users' }, 500);
	}
}

export async function addUser(c: AuthContext) {
	try {
		const currentUser = c.get('user');
		if (!isAdmin(currentUser)) {
			return c.json({ error: 'Unauthorized' }, 403);
		}

		let body: unknown;
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'Invalid JSON body' }, 400);
		}

		const { username, password, project, role } = (body ?? {}) as Record<string, unknown>;
		if (
			!isNonEmptyString(username) ||
			typeof password !== 'string' ||
			password.length === 0 ||
			!isNonEmptyString(project) ||
			!isNonEmptyString(role)
		) {
			return c.json({ error: 'Missing required fields' }, 400);
		}
		const invalid = assignmentError(project, role);
		if (invalid) {
			return c.json({ error: invalid }, 400);
		}

		if (await checkUserExists(c.env, username)) {
			return c.json({ error: 'User already exists' }, 409);
		}

		const hashedPassword = await hashPassword(password);
		const result = await c.env.DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind(username, hashedPassword, project, role)
			.run();

		if (result.success) {
			return c.json({ message: 'User added successfully' }, 201);
		} else {
			throw new Error('Failed to insert user into database');
		}
	} catch (error) {
		logger.error('Error adding user:', error);
		return c.json({ error: 'Error adding user' }, 500);
	}
}

export async function updateUser(c: AuthContext) {
	const currentUser = c.get('user');
	const username = c.req.param('username');
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: 'Invalid JSON body' }, 400);
	}
	const { password, project, role } = (body ?? {}) as Record<string, unknown>;

	if (!isAdmin(currentUser) && currentUser.username !== username) {
		return c.json({ error: 'Unauthorized' }, 403);
	}
	if (password !== undefined && typeof password !== 'string') {
		return c.json({ error: 'Invalid password' }, 400);
	}
	if ((project !== undefined && typeof project !== 'string') || (role !== undefined && typeof role !== 'string')) {
		return c.json({ error: 'Invalid project or role' }, 400);
	}

	const updates = [];
	const binds = [];
	if (password) {
		updates.push('password = ?');
		binds.push(await hashPassword(password));
	}
	if ((project || role) && isAdmin(currentUser)) {
		// Validate the pair the user ends up with, so demoting the init admin
		// (project "all") without moving it to a project is refused.
		const existing = await c.env.DB.prepare('SELECT project, role FROM auth WHERE username = ?')
			.bind(username)
			.first<{ project: string; role: string }>();
		if (!existing) {
			return c.json({ error: 'User not found' }, 404);
		}
		const invalid = assignmentError(project || existing.project, role || existing.role);
		if (invalid) {
			return c.json({ error: invalid }, 400);
		}
		if (project) {
			updates.push('project = ?');
			binds.push(project);
		}
		if (role) {
			updates.push('role = ?');
			binds.push(role);
		}
	}
	if (updates.length === 0) {
		return c.json({ error: 'No updates provided' }, 400);
	}
	try {
		await c.env.DB.prepare(`UPDATE auth SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE username = ?`)
			.bind(...binds, username)
			.run();
		return c.json({ message: 'User updated successfully' }, 200);
	} catch (error) {
		logger.error('Error updating user:', error);
		return c.json({ error: 'Error updating user' }, 500);
	}
}

export async function deleteUser(c: AuthContext) {
	const currentUser = c.get('user');
	if (!isAdmin(currentUser)) {
		return c.json({ error: 'Unauthorized' }, 403);
	}

	const username = c.req.param('username');
	if (!username) {
		return c.json({ error: 'Bad Request: Missing username' }, 400);
	}
	try {
		const userExists = await checkUserExists(c.env, username);
		if (!userExists) {
			return c.json({ error: 'User not found' }, 404);
		}

		const result = await c.env.DB.prepare('DELETE FROM auth WHERE username = ?').bind(username).run();

		if (result.meta?.changes === 0) {
			return c.json({ error: 'User not found' }, 404);
		}

		return c.json({ message: 'User deleted successfully' }, 200);
	} catch (error) {
		logger.error('Error deleting user:', error);
		return c.json({ error: 'Error deleting user' }, 500);
	}
}

// Admin user initialization. Exposed directly as the POST /config/init handler so
// its response reaches the client. Authorization is enforced by requireBootstrapToken.
export async function initAdminUser(c: AuthContext): Promise<Response> {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch (error) {
		logger.debug('Invalid JSON body for initial admin user creation');
		return c.json({ error: 'Invalid JSON body' }, 400);
	}

	const { username, password } = (body ?? {}) as { username?: unknown; password?: unknown };
	if (
		typeof username !== 'string' ||
		username.trim() === '' ||
		typeof password !== 'string' ||
		password.trim() === ''
	) {
		return c.json({ error: 'Missing username or password' }, 400);
	}

	try {
		if (await checkUserExists(c.env, username)) {
			return c.json({ error: 'User already exists' }, 409);
		}

		const hashedPassword = await hashPassword(password);
		await c.env.DB.prepare('INSERT INTO auth (username, password, project, role) VALUES (?, ?, ?, ?)')
			.bind(username, hashedPassword, 'all', 'admin')
			.run();
		return c.json({ message: 'Initial admin user created successfully' }, 201);
	} catch (error) {
		logger.error('Error creating initial admin user:', error);
		// A concurrent insert can still hit the UNIQUE constraint after the check above.
		try {
			if (await checkUserExists(c.env, username)) {
				return c.json({ error: 'User already exists' }, 409);
			}
		} catch {
			// Fall through to the generic error response.
		}
		return c.json({ error: 'Error creating initial admin user' }, 500);
	}
}

// Backup function
export async function createUsersBackup(env: Env): Promise<any[]> {
	return await fetchAllUsers(env);
}
