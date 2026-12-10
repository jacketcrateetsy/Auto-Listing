import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

/**
 * Loads server-only environment variables from gitignored `.env` files during
 * local/development runs without ever overriding platform-injected variables
 * (such as Cloud Run / host environment secrets or shell exports).
 */
export function loadServerEnv(): void {
  const cwd = process.cwd();
  const candidates =
    process.env.NODE_ENV === 'production' ? ['.env'] : ['.env.local', '.env'];

  for (const filename of candidates) {
    const fullPath = path.resolve(cwd, filename);
    if (fs.existsSync(fullPath)) {
      dotenv.config({ path: fullPath, override: false });
    }
  }
}

loadServerEnv();
