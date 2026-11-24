// Endpoints that are global for every authenticated user, but only on the
// exact path. Sub-paths (for example /api/v1/states/<project>/...) are
// project-scoped and must go through the project authorization check.
export const GLOBAL_EXACT_PATHS = ['/api/v1/states'];

// Endpoints that are global for every authenticated user, on the exact path
// and on any path below it (for example /api/v1/users/<username>).
export const GLOBAL_PATH_PREFIXES = ['/api/v1/users', '/api/v1/config', '/api/v1/backup'];

// Returns true when the given pathname is a global endpoint.
export function isGlobalEndpoint(pathname: string): boolean {
	return (
		GLOBAL_EXACT_PATHS.includes(pathname) ||
		GLOBAL_PATH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
	);
}
