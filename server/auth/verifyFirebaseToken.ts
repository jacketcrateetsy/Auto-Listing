import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';

export interface AuthenticatedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  idToken: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

let cachedConfig: { projectId: string; firestoreDatabaseId: string } | null = null;

export function getFirebaseServerConfig(): { projectId: string; firestoreDatabaseId: string } {
  if (cachedConfig) return cachedConfig;
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error('firebase-applet-config.json is missing on the server.');
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    projectId?: string;
    firestoreDatabaseId?: string;
  };
  if (!raw.projectId || raw.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is not configured in firebase-applet-config.json.');
  }
  cachedConfig = {
    projectId: raw.projectId,
    firestoreDatabaseId: raw.firestoreDatabaseId || '(default)',
  };
  return cachedConfig;
}

function getAdminAuth() {
  const { projectId } = getFirebaseServerConfig();
  const app = getApps().length ? getApp() : initializeApp({ projectId });
  return getAuth(app);
}

export function isDecodedTokenVerified(decoded: {
  uid?: unknown;
  email?: unknown;
  email_verified?: unknown;
}): decoded is { uid: string; email: string; email_verified: true } {
  return (
    typeof decoded.uid === 'string' &&
    decoded.uid.length > 0 &&
    typeof decoded.email === 'string' &&
    decoded.email.trim().length > 0 &&
    decoded.email_verified === true
  );
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing or invalid Authorization Bearer token.' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'Empty authentication token.' });
      return;
    }

    const decoded = await getAdminAuth().verifyIdToken(token);
    if (!decoded.uid) {
      res.status(401).json({ error: 'Invalid authentication token.' });
      return;
    }

    if (!isDecodedTokenVerified(decoded)) {
      res.status(403).json({ error: 'Email verification is required.' });
      return;
    }

    req.user = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: true,
      idToken: token,
    };
    next();
  } catch {
    res.status(401).json({ error: 'Unauthorized: Invalid or expired authentication token.' });
  }
}
