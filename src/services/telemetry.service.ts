import 'dotenv/config';
import { query } from '../db/pool';
import { deviceService } from './device.service';
import { configService } from './config.service';
import { logService } from './log.service';

export class TelemetryService {
    private routeHandler: ((deviceId: string, reported: Record<string, any>) => void) | null = null;
    private sseHandler: ((deviceId: string, payload: Record<string, any>) => void) | null = null;
    private mvpDeviceId: string | null = null;
    private readonly MAX_TELEMETRY_ROWS = 100;

    async init(): Promise<void> {
        try {
            const { rows } = await query<{ id: string }>(
                'SELECT id FROM public.devices ORDER BY created_at ASC LIMIT 1'
            );
            if (rows[0]) {
                this.mvpDeviceId = rows[0].id;
                console.log(`✅ TelemetryService: MVP device resolved to ${rows[0].id}`);
            } else {
                console.warn('⚠️ TelemetryService: No registered device found. Anonymous telemetry will be dropped until a device is registered.');
            }
        } catch (err) {
            console.warn('⚠️ TelemetryService: Failed to resolve MVP device at startup:', err);
        }
    }

    onRoute(handler: (deviceId: string, reported: Record<string, any>) => void): void {
        this.routeHandler = handler;
    }

    onSSE(handler: (deviceId: string, payload: Record<string, any>) => void): void {
        this.sseHandler = handler;
    }

    ingest(topic: string, payload: Buffer): void {
        const maxBytes = parseInt(configService.get('telemetry_max_payload_bytes') || '4096', 10);
        if (payload.length > maxBytes) {
            logService.warn('arduino', 'telemetry', `Payload too large, dropping (${payload.length} bytes)`, { topic, limit: maxBytes });
            console.warn(`TelemetryService: Payload too large (${payload.length} bytes > ${maxBytes} limit), dropping.`, { topic });
            return;
        }

        let parsed: Record<string, any>;
        try {
            parsed = JSON.parse(payload.toString());
        } catch {
            logService.error('arduino', 'telemetry', 'Received non-JSON payload, dropping', { topic });
            console.warn('TelemetryService: Received non-JSON payload, dropping.', {
                topic,
                raw: payload.toString().substring(0, 200),
            });
            return;
        }

        const deviceId = this.resolveDeviceId(topic, parsed);
        if (!deviceId) {
            logService.warn('arduino', 'telemetry', 'Could not resolve device ID from telemetry payload', { topic });
            console.warn('TelemetryService: Could not resolve device ID, dropping.', { topic });
            return;
        }

        logService.info('arduino', 'telemetry', 'Ingested device telemetry', { deviceId });

        // ── Synchronous pipeline (in-memory, zero DB) ────────────
        deviceService.updateReported(deviceId, parsed);

        if (this.routeHandler) {
            try {
                this.routeHandler(deviceId, parsed);
            } catch (err) {
                console.error('TelemetryService: RouteService.onTelemetry threw:', err);
            }
        }

        if (this.sseHandler) {
            try {
                this.sseHandler(deviceId, parsed);
            } catch (err) {
                console.error('TelemetryService: SSE broadcast threw:', err);
            }
        }

        // ── Async operations (fire-and-forget, not awaited) ──────
        this.persistTelemetry(deviceId, parsed);
        deviceService.updateLastSeen(deviceId);
    }

    private resolveDeviceId(topic: string, parsed: Record<string, any>): string | null {
        if (parsed.device_id && typeof parsed.device_id === 'string') {
            return parsed.device_id;
        }

        const segments = topic.split('/');
        if (segments.length >= 4) {
            return segments[2];
        }

        if (this.mvpDeviceId) {
            return this.mvpDeviceId;
        }

        return null;
    }

    private persistTelemetry(deviceId: string, raw: Record<string, any>): void {
        query(
            `INSERT INTO public.telemetry (device_id, recorded_at, raw)
             VALUES ($1, $2, $3::jsonb)`,
            [deviceId, new Date().toISOString(), JSON.stringify(raw)]
        )
            .then(() => {
                this.pruneTelemetry(deviceId);
            })
            .catch((error) => {
                console.error(`TelemetryService: DB insert failed for device ${deviceId}:`, error);
            });
    }

    private pruneTelemetry(deviceId: string): void {
        query(
            `DELETE FROM public.telemetry
             WHERE device_id = $1
               AND id NOT IN (
                   SELECT id FROM public.telemetry
                   WHERE device_id = $1
                   ORDER BY recorded_at DESC, id DESC
                   LIMIT $2
               )`,
            [deviceId, this.MAX_TELEMETRY_ROWS]
        ).catch((delError) => {
            console.error(`TelemetryService: Prune failed for device ${deviceId}:`, delError);
        });
    }
}

export const telemetryService = new TelemetryService();
