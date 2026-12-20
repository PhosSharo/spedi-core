import 'dotenv/config';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from '../db/pool';

export interface AuthenticatedUser {
    id: string;
    email: string;
    is_superuser: boolean;
}

interface UserAuthRow {
    id: string;
    email: string;
    password_hash: string;
    is_superuser: boolean;
}

export class AuthService {
    private getJwtSecret(): string {
        const secret = process.env.JWT_SECRET;
        if (!secret) {
            throw new Error('JWT_SECRET environment variable is not configured');
        }
        return secret;
    }

    async login(email: string, password: string) {
        const normalizedEmail = email.trim().toLowerCase();
        const { rows } = await query<UserAuthRow>(
            'SELECT id, email, password_hash, is_superuser FROM public.users WHERE LOWER(email) = $1 LIMIT 1',
            [normalizedEmail]
        );

        const user = rows[0];
        if (!user) {
            throw new Error('Invalid login credentials');
        }

        const validPassword = await bcrypt.compare(password, user.password_hash);
        if (!validPassword) {
            throw new Error('Invalid login credentials');
        }

        const secret = this.getJwtSecret();
        const expiresIn = Number(process.env.JWT_EXPIRES_IN_SEC) || 86400; // Default: 24 hours
        const isSuperuser = Boolean(user.is_superuser);

        const accessToken = jwt.sign(
            {
                sub: user.id,
                email: user.email,
                is_superuser: isSuperuser,
            },
            secret,
            {
                algorithm: 'HS256',
                expiresIn,
            }
        );

        return {
            user: {
                id: user.id,
                email: user.email,
                is_superuser: isSuperuser,
            },
            session: {
                access_token: accessToken,
                refresh_token: '',
                expires_in: expiresIn,
            },
        };
    }

    async logout(): Promise<void> {
        // Stateless HS256 JWT — active control sessions are closed by route handler
    }

    /**
     * Verifies an HS256 JWT locally using JWT_SECRET.
     * Used across REST (auth.plugin.ts), SSE (/events), and WebSocket (/control).
     */
    async verifyToken(token: string): Promise<AuthenticatedUser | null> {
        const secret = process.env.JWT_SECRET;
        if (!secret) {
            console.error('Cannot verify token: JWT_SECRET is not configured.');
            return null;
        }

        try {
            const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
            if (!decoded || typeof decoded.sub !== 'string' || typeof decoded.email !== 'string') {
                return null;
            }
            return {
                id: decoded.sub,
                email: decoded.email,
                is_superuser: decoded.is_superuser === true,
            };
        } catch {
            return null;
        }
    }
}

export const authService = new AuthService();
