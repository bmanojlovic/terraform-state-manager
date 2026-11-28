// Endpoints that are global for every authenticated user, but only on the
// exact path. Sub-paths (for example /api/v1/states/<project>/...) are
// project-scoped and must go through the project authorization check.
export const GLOBAL_EXACT_PATHS = ['/api/v1/states'];

// Returns true when the given pathname is a global endpoint.
export function isGlobalEndpoint(pathname: string): boolean {
	return GLOBAL_EXACT_PATHS.includes(pathname);
}
