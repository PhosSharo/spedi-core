import 'dotenv/config';
import { query } from '../db/pool';
import { logService } from './log.service';

export interface ConfigRow {
    id: number;
    key: string;
    value: string;
    description: string | null;
    updated_at: string;
    updated_by: string | null;
}

export class ConfigService {
    private configMap: Map<string, ConfigRow> = new Map();

    /**
     * Loads all config rows from PostgreSQL into the in-memory map.
     */
    async load(): Promise<void> {
        const { rows } = await query<ConfigRow>(
            'SELECT id, key, value, description, updated_at, updated_by FROM public.config ORDER BY id ASC'
        );

        this.configMap.clear();
        for (const row of rows) {
            this.configMap.set(row.key, row);
        }
        console.log(`✅ ConfigService: Loaded ${this.configMap.size} rows into memory.`);
    }

    /**
     * Synchronously retrieves a configuration value by key.
     */
    get(key: string): string | undefined {
        return this.configMap.get(key)?.value;
    }

    /**
     * Updates multiple configuration keys in both PostgreSQL and memory.
     */
    async update(
        updates: { original_key?: string; key: string; value: string }[],
        userId: string
    ): Promise<{ mqttNeedsReload: boolean }> {
        let mqttNeedsReload = false;

        for (const { original_key, key, value } of updates) {
            if (original_key && original_key !== key) {
                await query('DELETE FROM public.config WHERE key = $1', [original_key]);
                this.configMap.delete(original_key);
                if (original_key.startsWith('mqtt_')) mqttNeedsReload = true;
            }

            if (key.startsWith('mqtt_')) mqttNeedsReload = true;

            const { rows } = await query<ConfigRow>(
                `INSERT INTO public.config (key, value, updated_by, updated_at)
                 VALUES ($1, $2, $3, NOW())
                 ON CONFLICT (key) DO UPDATE
                 SET value = EXCLUDED.value,
                     updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()
                 RETURNING id, key, value, description, updated_at, updated_by`,
                [key, value, userId]
            );

            if (rows[0]) {
                this.configMap.set(key, rows[0]);
            }
        }

        console.log(`✅ ConfigService: Updated ${updates.length} keys by user ${userId}.`);
        logService.info('system', 'config', `Configuration updated (${updates.length} keys)`, {
            keys: updates.map((u) => u.key),
        });

        return { mqttNeedsReload };
    }

    /**
     * Returns all configuration rows as an array.
     */
    getAll(): ConfigRow[] {
        return Array.from(this.configMap.values());
    }
}

export const configService = new ConfigService();
