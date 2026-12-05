import { logger } from './logger';

// A project name is a single path segment: non-empty, not the current or parent
// directory, and without either path separator. Callers must distinguish an
// absent parameter (undefined) from a present but invalid one.
export function isValidProjectName(project: string): boolean {
  return project !== '' && project !== '.' && project !== '..' && !project.includes('/') && !project.includes('\\');
}

// Utility function to sanitize file paths
export function sanitizePath(path: string): string {
  // Remove any '..' or '.' components to prevent directory traversal
  const parts = path.split(/[\/\\]+/);
  const filteredParts = parts.filter(part => part !== '.' && part !== '..');
  
  // Join the parts and remove any leading or trailing slashes
  return filteredParts.join('/').replace(/^\/+|\/+$/g, '');
}

// Function to hash a password using PBKDF2 (available in Workers)
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const encoder = new TextEncoder();
  const passwordData = encoder.encode(password);
  
  // Import password as key material for PBKDF2
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    passwordData,
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  
  // Derive key using PBKDF2 with salt
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt,
      iterations: 100000, // OWASP recommended minimum
      hash: 'SHA-256'
    },
    keyMaterial,
    256 // 32 bytes
  );
  
  // Combine salt and derived key
  const result = new Uint8Array(salt.length + derivedBits.byteLength);
  result.set(salt);
  result.set(new Uint8Array(derivedBits), salt.length);
  
  return btoa(String.fromCharCode(...result));
}

// Compare two byte arrays without an early exit on the first difference.
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    try {
      return subtle.timingSafeEqual(a, b);
    } catch {
      // Fall through to the manual comparison when the runtime rejects it.
    }
  }

  let difference = 0;
  for (let index = 0; index < a.length; index++) {
    difference |= a[index] ^ b[index];
  }
  return difference === 0;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    const combined = new Uint8Array(atob(storedHash).split('').map(char => char.charCodeAt(0)));
    // A valid hash is a 16 byte salt followed by a 32 byte derived key.
    if (combined.length !== 48) return false;

    const salt = combined.slice(0, 16);
    const storedDerivedKey = combined.slice(16);
    
    const encoder = new TextEncoder();
    const passwordData = encoder.encode(password);
    
    // Import password as key material
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      passwordData,
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    
    // Derive key with same parameters
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: salt,
        iterations: 100000,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );
    
    const newDerivedKey = new Uint8Array(derivedBits);
    
    return constantTimeEqual(newDerivedKey, storedDerivedKey);
  } catch (error) {
    logger.error('Password verification error:', error);
    return false;
  }
}
