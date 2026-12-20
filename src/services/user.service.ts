import bcrypt from 'bcryptjs';
import { query } from '../db/pool';

export interface UserRecord {
    id: string;
    email: string;
    is_superuser: boolean;
    created_at: string;
}

const BCRYPT_ROUNDS = 10;

export class UserService {
    async listUsers(): Promise<UserRecord[]> {
        const { rows } = await query<UserRecord>(
            'SELECT id, email, is_superuser, created_at FROM public.users ORDER BY created_at DESC'
        );
        return rows.map((u) => ({
            id: u.id,
            email: u.email,
            is_superuser: Boolean(u.is_superuser),
            created_at: u.created_at,
        }));
    }

    async createUser(email: string, password: string): Promise<UserRecord> {
        const normalizedEmail = email?.trim().toLowerCase();
        if (!normalizedEmail || !password) {
            throw new Error('Email and password are required');
        }
        if (password.length < 6) {
            throw new Error('Password must be at least 6 characters');
        }

        const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

        try {
            // Strictly force is_superuser = FALSE on API user creation
            const { rows } = await query<UserRecord>(
                `INSERT INTO public.users (email, password_hash, is_superuser)
                 VALUES ($1, $2, FALSE)
                 RETURNING id, email, is_superuser, created_at`,
                [normalizedEmail, passwordHash]
            );
            return {
                ...rows[0],
                is_superuser: false,
            };
        } catch (err: any) {
            if (err?.code === '23505') {
                throw new Error('A user with this email already exists');
            }
            throw err;
        }
    }

    async updateUser(id: string, data: { email?: string; password?: string }): Promise<void> {
        const sets: string[] = [];
        const values: any[] = [];
        let paramIdx = 1;

        if (data.email !== undefined && data.email.trim() !== '') {
            sets.push(`email = $${paramIdx++}`);
            values.push(data.email.trim().toLowerCase());
        }

        if (data.password !== undefined && data.password !== '') {
            if (data.password.length < 6) {
                throw new Error('Password must be at least 6 characters');
            }
            const passwordHash = await bcrypt.hash(data.password, BCRYPT_ROUNDS);
            sets.push(`password_hash = $${paramIdx++}`);
            values.push(passwordHash);
        }

        if (sets.length === 0) {
            return;
        }

        sets.push(`updated_at = NOW()`);
        values.push(id);

        try {
            // Explicitly never modifies is_superuser to prevent privilege elevation
            const { rowCount } = await query(
                `UPDATE public.users SET ${sets.join(', ')} WHERE id = $${paramIdx}`,
                values
            );
            if (!rowCount) {
                throw new Error('User not found');
            }
        } catch (err: any) {
            if (err?.code === '23505') {
                throw new Error('A user with this email already exists');
            }
            throw err;
        }
    }

    async deleteUser(id: string): Promise<void> {
        const { rowCount } = await query('DELETE FROM public.users WHERE id = $1', [id]);
        if (!rowCount) {
            throw new Error('User not found');
        }
    }
}

export const userService = new UserService();
