import { describe, it, expect, vi, beforeEach } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

describe('AuthService & UserService — Self-Hosted JWT + bcryptjs', () => {
    const TEST_SECRET = 'unit_test_hs256_secret_key_32_bytes_minimum';
    let authService: any;
    let userService: any;
    let mockQuery: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        vi.resetModules();
        process.env.JWT_SECRET = TEST_SECRET;

        mockQuery = vi.fn();
        vi.doMock('../db/pool', () => ({
            query: mockQuery,
        }));

        const authMod = await import('../services/auth.service');
        authService = authMod.authService;

        const userMod = await import('../services/user.service');
        userService = userMod.userService;
    });

    it('should verify password with bcryptjs and issue an HS256 JWT on login', async () => {
        const hash = await bcrypt.hash('CorrectHorseBatteryStaple!', 10);
        mockQuery.mockResolvedValueOnce({
            rows: [
                {
                    id: '11111111-2222-3333-4444-555555555555',
                    email: 'admin@spedi.io',
                    password_hash: hash,
                    is_superuser: true,
                },
            ],
            rowCount: 1,
        });

        const result = await authService.login('ADMIN@spedi.io', 'CorrectHorseBatteryStaple!');

        expect(result.user).toEqual({
            id: '11111111-2222-3333-4444-555555555555',
            email: 'admin@spedi.io',
            is_superuser: true,
        });
        expect(typeof result.session.access_token).toBe('string');

        const verified = await authService.verifyToken(result.session.access_token);
        expect(verified).toEqual({
            id: '11111111-2222-3333-4444-555555555555',
            email: 'admin@spedi.io',
            is_superuser: true,
        });
    });

    it('should reject wrong password with Invalid login credentials', async () => {
        const hash = await bcrypt.hash('RealPassword123', 10);
        mockQuery.mockResolvedValueOnce({
            rows: [
                {
                    id: '11111111-2222-3333-4444-555555555555',
                    email: 'user@spedi.io',
                    password_hash: hash,
                    is_superuser: false,
                },
            ],
            rowCount: 1,
        });

        await expect(authService.login('user@spedi.io', 'WrongPassword!')).rejects.toThrow(
            'Invalid login credentials'
        );
    });

    it('should return null when verifying a token signed with a different secret', async () => {
        const forgedToken = jwt.sign(
            { sub: 'attacker-id', email: 'evil@spedi.io', is_superuser: true },
            'wrong_secret',
            { algorithm: 'HS256' }
        );

        const verified = await authService.verifyToken(forgedToken);
        expect(verified).toBeNull();
    });

    it('should hash password and force is_superuser=false when creating a user via UserService', async () => {
        mockQuery.mockImplementationOnce(async (_sql: string, params: any[]) => ({
            rows: [
                {
                    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                    email: params[0],
                    is_superuser: false,
                    created_at: '2026-12-18T00:00:00.000Z',
                },
            ],
            rowCount: 1,
        }));

        const created = await userService.createUser('Operator@Spedi.io', 'SecretPass123');

        expect(created.email).toBe('operator@spedi.io');
        expect(created.is_superuser).toBe(false);

        const [sql, params] = mockQuery.mock.calls[0];
        expect(sql).toContain('INSERT INTO public.users');
        expect(sql).toContain('FALSE');
        expect(params[0]).toBe('operator@spedi.io');
        expect(await bcrypt.compare('SecretPass123', params[1])).toBe(true);
    });
});
