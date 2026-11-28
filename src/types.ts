import { Env as HonoEnv, Context } from 'hono';
import type { TelemetryRecorder } from './telemetry';

// Extended environment interface for the application

export interface Env extends HonoEnv {
  DB: D1Database;        // D1 database for storing metadata and locks
  BUCKET: R2Bucket;      // R2 bucket for storing Terraform state files
  AUTH_TOKEN: string;    // Authentication token for admin operations
  OTEL_EXPORTER_OTLP_ENDPOINT?: string; // OTLP/HTTP base URL, unset disables telemetry
  OTEL_EXPORTER_OTLP_HEADERS?: string;  // OTLP headers as key=value,key2=value2 (secret)
}

export interface User {
  username: string;
  project: string;
  role: string;
}

export interface Variables {
  user: User;
  telemetry: TelemetryRecorder;
}

export type AuthContext = Context<{ Bindings: Env, Variables: Variables }>;

// Helper functions for authorization
export const isAdmin = (user: User): boolean => user.role === 'admin';

export const requireAdmin = (c: AuthContext): Response | null => {
  const user = c.get('user');
  return isAdmin(user) ? null : c.json({ error: 'Unauthorized' }, 403);
};
