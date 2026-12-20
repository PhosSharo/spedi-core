import 'dotenv/config';
import { query } from '../db/pool';
import { configService } from './config.service';
import { logService } from './log.service';

export interface DeviceRecord {
    id: string;
    name: string;
    mqtt_client_id: string;
    owner_id: string;
    created_at: string;
    last_seen_at: string | null;
}

/**
 * In-memory Device Shadow — the authoritative source of truth for
 * what the device should be doing (desired) vs what it reports (reported).
 */
export interface DeviceShadow {
    desired: {
        mode: 'idle' | 'manual' | 'auto';
        throttle: number;
        steering: number;
        route: Array<{ lat: number; lng: number }> | null;
        [key: string]: any;
    };
    reported: Record<string, any>;
}

export interface DeviceState {
    desired: DeviceShadow['desired'];
    reported: DeviceShadow['reported'];
    delta: Record<string, any>;
}

export class DeviceService {
    private shadows: Map<string, DeviceShadow> = new Map();

    private mqtt: {
        publishJoystick: (payload: { throttle: number; steering: number }) => void;
        publishRoute: (action: string, waypoints?: Array<{ lat: number; lng: number }>) => void;
    } | null = null;

    init(mqtt: {
        publishJoystick: (payload: { throttle: number; steering: number }) => void;
        publishRoute: (action: string, waypoints?: Array<{ lat: number; lng: number }>) => void;
    }): void {
        this.mqtt = mqtt;
    }

    // ── Shadow Operations (synchronous, in-memory) ──────────────

    getActiveShadowDeviceIds(): string[] {
        return Array.from(this.shadows.keys());
    }

    private getOrCreateShadow(deviceId: string): DeviceShadow {
        let shadow = this.shadows.get(deviceId);
        if (!shadow) {
            shadow = {
                desired: {
                    mode: 'idle',
                    throttle: 0,
                    steering: 0,
                    route: null,
                },
                reported: {},
            };
            this.shadows.set(deviceId, shadow);
        }
        return shadow;
    }

    updateReported(deviceId: string, payload: Record<string, any>): void {
        const shadow = this.getOrCreateShadow(deviceId);
        const mappingRaw = configService.get('telemetry_field_map');

        if (mappingRaw) {
            try {
                const map: Record<string, string> = JSON.parse(mappingRaw);
                for (const [deviceKey, shadowKey] of Object.entries(map)) {
                    if (payload[deviceKey] !== undefined) {
                        shadow.reported[shadowKey] = payload[deviceKey];
                    }
                }
            } catch {
                Object.assign(shadow.reported, payload);
            }
        } else {
            Object.assign(shadow.reported, payload);
        }
    }

    setDesired(deviceId: string, partial: Partial<DeviceShadow['desired']>): void {
        const shadow = this.getOrCreateShadow(deviceId);
        shadow.desired = { ...shadow.desired, ...partial };
    }

    resetDesired(deviceId: string): void {
        const shadow = this.getOrCreateShadow(deviceId);
        shadow.desired = {
            mode: 'idle',
            throttle: 0,
            steering: 0,
            route: null,
        };
    }

    // ── Publish Operations (fire-and-forget, zero await) ────────

    publishJoystick(deviceId: string, payload: { throttle: number; steering: number }): void {
        this.setDesired(deviceId, { throttle: payload.throttle, steering: payload.steering });
        if (this.mqtt) {
            this.mqtt.publishJoystick(payload);
        }
    }

    publishRoute(deviceId: string, action: string, waypoints?: Array<{ lat: number; lng: number }>): void {
        if (action === 'start' && waypoints) {
            this.setDesired(deviceId, { mode: 'auto', route: waypoints });
            logService.info('mobile', 'route', `Autonomous route dispatched (${waypoints.length} wpts)`);
        } else if (action === 'stop') {
            this.resetDesired(deviceId);
            logService.info('mobile', 'route', 'Route execution aborted by user');
        }
        if (this.mqtt) {
            this.mqtt.publishRoute(action, waypoints);
        }
    }

    getState(deviceId: string): DeviceState {
        const shadow = this.getOrCreateShadow(deviceId);

        const delta: Record<string, any> = {};
        const reportedRecord = shadow.reported as Record<string, any>;
        for (const key of Object.keys(shadow.desired)) {
            const desiredVal = shadow.desired[key];
            const reportedVal = reportedRecord[key];
            if (JSON.stringify(desiredVal) !== JSON.stringify(reportedVal)) {
                delta[key] = { desired: desiredVal, reported: reportedVal };
            }
        }

        return {
            desired: { ...shadow.desired },
            reported: { ...shadow.reported },
            delta,
        };
    }

    getReported(deviceId: string): Record<string, any> {
        return this.shadows.get(deviceId)?.reported ?? {};
    }

    // ── DB Operations (async via pg pool) ───────────────────────

    async listDevices(): Promise<DeviceRecord[]> {
        const { rows } = await query<DeviceRecord>(
            'SELECT id, name, mqtt_client_id, owner_id, created_at, last_seen_at FROM public.devices ORDER BY created_at ASC'
        );
        return rows;
    }

    async getDeviceById(id: string): Promise<DeviceRecord | null> {
        const { rows } = await query<DeviceRecord>(
            'SELECT id, name, mqtt_client_id, owner_id, created_at, last_seen_at FROM public.devices WHERE id = $1 LIMIT 1',
            [id]
        );
        return rows[0] ?? null;
    }

    async registerDevice(name: string, mqttClientId: string, ownerId: string): Promise<DeviceRecord> {
        const { rows } = await query<DeviceRecord>(
            `INSERT INTO public.devices (name, mqtt_client_id, owner_id)
             VALUES ($1, $2, $3)
             RETURNING id, name, mqtt_client_id, owner_id, created_at, last_seen_at`,
            [name, mqttClientId, ownerId]
        );
        return rows[0];
    }

    async updateDevice(id: string, name?: string, mqttClientId?: string): Promise<DeviceRecord> {
        const sets: string[] = [];
        const values: any[] = [];
        let idx = 1;

        if (name !== undefined) {
            sets.push(`name = $${idx++}`);
            values.push(name);
        }
        if (mqttClientId !== undefined) {
            sets.push(`mqtt_client_id = $${idx++}`);
            values.push(mqttClientId);
        }

        values.push(id);

        const { rows } = await query<DeviceRecord>(
            `UPDATE public.devices
             SET ${sets.join(', ')}
             WHERE id = $${idx}
             RETURNING id, name, mqtt_client_id, owner_id, created_at, last_seen_at`,
            values
        );
        return rows[0];
    }

    updateLastSeen(deviceId: string): void {
        query('UPDATE public.devices SET last_seen_at = NOW() WHERE id = $1', [deviceId]).catch((err) => {
            console.error(`Failed to update last_seen_at for ${deviceId}:`, err);
        });
    }

    async deleteDevice(deviceId: string): Promise<void> {
        await query('DELETE FROM public.devices WHERE id = $1', [deviceId]);
        this.shadows.delete(deviceId);
    }
}

export const deviceService = new DeviceService();
