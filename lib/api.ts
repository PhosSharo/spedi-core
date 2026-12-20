import { getToken } from './auth-store';

declare global {
    interface Window {
        __SPEDI_API_URL__?: string;
        _apiUrlLogged?: boolean;
    }
}

const DEFAULT_API_URL = 'http://127.0.0.1:3000';

function stripTrailingSlashes(url: string): string {
    return url.trim().replace(/\/+$/, '');
}

/**
 * Helper to dynamically resolve the API base URL.
 * Priority:
 *  1. Runtime-injected `window.__SPEDI_API_URL__` (from server env in app/layout.tsx)
 *  2. Build-time `process.env.NEXT_PUBLIC_API_URL`
 *  3. Default self-hosted API URL (`http://127.0.0.1:3000`)
 *
 * If the resolved URL points to localhost/127.0.0.1, but the user opens the dashboard
 * via a VPS IP or LAN IP, rewrite the host to `window.location.hostname` so remote
 * browsers connect to the VPS/host API instead of their own loopback interface.
 */
export function resolveApiUrl(): string {
    const runtimeUrl =
        typeof window !== 'undefined' && typeof window.__SPEDI_API_URL__ === 'string'
            ? window.__SPEDI_API_URL__.trim()
            : '';

    const rawUrl = runtimeUrl || (process.env.NEXT_PUBLIC_API_URL || '').trim() || DEFAULT_API_URL;
    let resolvedUrl = stripTrailingSlashes(rawUrl);

    if (typeof window !== 'undefined') {
        try {
            const parsed = new URL(resolvedUrl);
            const isLocalTarget = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
            const browserHost = window.location.hostname;
            const isLocalBrowser = browserHost === '127.0.0.1' || browserHost === 'localhost';

            if (isLocalTarget && browserHost && !isLocalBrowser) {
                parsed.hostname = browserHost;
                resolvedUrl = stripTrailingSlashes(parsed.toString());
            }
        } catch {
            // Keep raw resolvedUrl if not a standard absolute URL
        }

        if (!window._apiUrlLogged) {
            console.log(`[SPEDI] Using API URL: ${resolvedUrl}`);
            window._apiUrlLogged = true;
        }
    }

    return resolvedUrl;
}

/**
 * Centralised fetch helper that:
 *  1. Prepends the resolved backend URL (VPS domain/IP, Docker host, or localhost).
 *  2. Attaches the JWT as a Bearer token.
 *
 * Usage:  const res = await apiFetch('/devices');
 */
export async function apiFetch(
    path: string,
    options: RequestInit = {},
): Promise<Response> {
    const token = getToken();
    const headers: Record<string, string> = {
        ...(options.headers as Record<string, string>),
    };

    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }

    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }

    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return fetch(`${resolveApiUrl()}${normalizedPath}`, { ...options, headers });
}

/** The raw backend base URL — used for SSE/WebSocket where apiFetch can't be used. */
export function getApiUrl(): string {
    return resolveApiUrl();
}

/**
 * Returns a WebSocket-compatible base URL derived from the API URL.
 * http://... → ws://...
 * https://... → wss://...
 */
export function getWsUrl(): string {
    return resolveApiUrl().replace(/^http/, 'ws');
}
