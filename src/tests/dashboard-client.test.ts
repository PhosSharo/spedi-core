import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { decodeJwtPayload, isJwtExpired } from '../../lib/auth-store';
import { resolveApiUrl, getWsUrl } from '../../lib/api';

describe('Dashboard Client Auth & API URL Resolution', () => {
    const originalWindow = (globalThis as any).window;
    const originalEnvApiUrl = process.env.NEXT_PUBLIC_API_URL;

    beforeEach(() => {
        delete (globalThis as any).window;
        delete process.env.NEXT_PUBLIC_API_URL;
    });

    afterEach(() => {
        if (originalWindow === undefined) {
            delete (globalThis as any).window;
        } else {
            (globalThis as any).window = originalWindow;
        }
        if (originalEnvApiUrl === undefined) {
            delete process.env.NEXT_PUBLIC_API_URL;
        } else {
            process.env.NEXT_PUBLIC_API_URL = originalEnvApiUrl;
        }
    });

    it('decodes base64url JWT payloads without padding and detects expiration accurately', () => {
        const validToken = jwt.sign(
            { sub: '11111111-1111-1111-1111-111111111111', email: 'admin@spedi.io', is_superuser: true },
            'test-secret-key',
            { algorithm: 'HS256', expiresIn: 3600 }
        );
        const decoded = decodeJwtPayload(validToken);
        expect(decoded?.email).toBe('admin@spedi.io');
        expect(decoded?.is_superuser).toBe(true);
        expect(isJwtExpired(validToken)).toBe(false);

        const expiredToken = jwt.sign(
            { sub: '22222222-2222-2222-2222-222222222222', email: 'old@spedi.io', is_superuser: false },
            'test-secret-key',
            { algorithm: 'HS256', expiresIn: -10 }
        );
        expect(isJwtExpired(expiredToken)).toBe(true);
    });

    it('defaults to self-hosted API port 3000 when no env or runtime URL is set', () => {
        expect(resolveApiUrl()).toBe('http://127.0.0.1:3000');
        expect(getWsUrl()).toBe('ws://127.0.0.1:3000');
    });

    it('prefers runtime window.__SPEDI_API_URL__ and strips trailing slashes', () => {
        process.env.NEXT_PUBLIC_API_URL = 'http://localhost:3000/';
        (globalThis as any).window = {
            __SPEDI_API_URL__: 'https://api.vps.example.com///',
            location: { hostname: 'dashboard.vps.example.com', protocol: 'https:' },
        };
        expect(resolveApiUrl()).toBe('https://api.vps.example.com');
        expect(getWsUrl()).toBe('wss://api.vps.example.com');
    });

    it('rewrites localhost target to remote VPS hostname when opened over VPS IP', () => {
        (globalThis as any).window = {
            __SPEDI_API_URL__: 'http://localhost:3000',
            location: { hostname: '203.0.113.42', protocol: 'http:' },
        };
        expect(resolveApiUrl()).toBe('http://203.0.113.42:3000');
        expect(getWsUrl()).toBe('ws://203.0.113.42:3000');
    });
});
