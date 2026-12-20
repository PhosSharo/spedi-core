import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { query, closeDatabasePool } from './pool';

const databaseUrl = process.env.DATABASE_URL;
const email = process.env.SUPERUSER_EMAIL?.trim().toLowerCase();
const password = process.env.SUPERUSER_PASSWORD;

if (!databaseUrl || !email || !password) {
    console.error('Missing environment variables. Ensure DATABASE_URL, SUPERUSER_EMAIL, and SUPERUSER_PASSWORD are set.');
    process.exit(1);
}

async function seedSuperuser() {
    console.log(`Seeding superuser: ${email}...`);

    try {
        const passwordHash = await bcrypt.hash(password!, 10);

        const { rows } = await query<{ id: string; email: string; is_superuser: boolean }>(
            `INSERT INTO public.users (email, password_hash, is_superuser)
             VALUES ($1, $2, TRUE)
             ON CONFLICT (email) DO UPDATE
             SET password_hash = EXCLUDED.password_hash,
                 is_superuser = TRUE,
                 updated_at = NOW()
             RETURNING id, email, is_superuser`,
            [email, passwordHash]
        );

        console.log(`Superuser seeded successfully (id=${rows[0].id}, email=${rows[0].email}).`);
    } catch (error) {
        console.error('Error seeding superuser:', error);
        process.exitCode = 1;
    } finally {
        await closeDatabasePool();
    }
}

seedSuperuser();
