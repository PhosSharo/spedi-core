import { getApiUrl } from './api';

const TOKEN_STORAGE_KEY = 'spedi_access_token';

export interface AuthUser {
    id: string;
    email: string;
    is_superuser: boolean;
}

let memoryToken: string | null = null;
let cachedUser: AuthUser | null = null;
let verifiedToken: string | null = null;

function isJwtExpired(token: string): boolean {
    try {
        const parts = token.split('.');
        if (parts.length !== 3) return true;
        const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(base64));
        if (typeof payload.exp === 'number') {
            return Date.now() >= payload.exp * 1000;
        }
        return false;
    } catch {
        return true;
    }
}

export const setToken = (t: string | null) => {
    memoryToken = t;
    if (!t) {
        cachedUser = null;
        verifiedToken = null;
    }
    if (typeof window !== 'undefined') {
        try {
            if (t) {
                window.localStorage.setItem(TOKEN_STORAGE_KEY, t);
            } else {
                window.localStorage.removeItem(TOKEN_STORAGE_KEY);
            }
        } catch {
            // Ignore storage errors (e.g. private browsing restrictions)
        }
    }
};

export const getToken = (): string | null => {
    if (memoryToken) return memoryToken;
    if (typeof window !== 'undefined') {
        try {
            const stored = window.localStorage.getItem(TOKEN_STORAGE_KEY);
            if (stored) {
                memoryToken = stored;
                return stored;
            }
        } catch {
            // Ignore storage errors
        }
    }
    return null;
};

/**
 * Authenticate against the Fastify API (POST /auth/login) and persist the signed HS256 JWT.
 */
export async function loginDirect(email: string, password: string) {
    const res = await fetch(`${getApiUrl()}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data?.message || data?.error || 'Authentication failed');
    }

    const accessToken: string = data.session.access_token;
    const user: AuthUser = {
        id: data.user.id,
        email: data.user.email,
        is_superuser: data.user.is_superuser === true,
    };

    setToken(accessToken);
    cachedUser = user;
    verifiedToken = accessToken;

    return {
        user,
        session: data.session,
    };
}

/**
 * Logout via POST /auth/logout (closes active control session) and clear local Bearer token.
 */
export async function logoutDirect() {
    const token = getToken();
    try {
        if (token) {
            await fetch(`${getApiUrl()}/auth/logout`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                },
            });
        }
    } finally {
        setToken(null);
    }
}

/**
 * Verify and return the current user profile using the stored Bearer token (GET /auth/me).
 * Returns null if unauthenticated or token is expired/invalid.
 */
export async function getCurrentUser(): Promise<AuthUser | null> {
    const token = getToken();
    if (!token) {
        return null;
    }

    if (isJwtExpired(token)) {
        setToken(null);
        return null;
    }

    if (cachedUser && verifiedToken === token) {
        return cachedUser;
    }

    try {
        const res = await fetch(`${getApiUrl()}/auth/me`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
            },
        });

        if (!res.ok) {
            setToken(null);
            return null;
        }

        const profile = await res.json();
        const user: AuthUser = {
            id: profile.id,
            email: profile.email,
            is_superuser: profile.is_superuser === true,
        };

        cachedUser = user;
        verifiedToken = token;
        return user;
    } catch {
        return null;
    }
}
