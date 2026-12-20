import { EventEmitter } from 'events';
import 'dotenv/config';
import { query } from '../db/pool';
import { deviceService } from './device.service';
import { logService } from './log.service';

const GRACE_PERIOD_MS = 30_000;

export interface ActiveSession {
    sessionId: string;
    userId: string;
    deviceId: string;
    connectedAt: string;
}

export class SessionService extends EventEmitter {
    /** One active session per device. Source of truth — memory. */
    private activeByDevice: Map<string, ActiveSession> = new Map();

    /** Reverse lookup: userId → deviceId. One session per user. */
    private activeByUser: Map<string, string> = new Map();

    /** Grace period timers, keyed by deviceId. */
    private graceTimers: Map<string, NodeJS.Timeout> = new Map();

    /** MQTT publish callback — injected to avoid circular imports. */
    private mqttPublishStop: (() => void) | null = null;

    init(mqttPublishStop: () => void): void {
        this.mqttPublishStop = mqttPublishStop;
    }

    // ── Hot-path reads (synchronous, in-memory) ─────────────────

    getActive(deviceId: string): ActiveSession | null {
        return this.activeByDevice.get(deviceId) ?? null;
    }

    isActive(userId: string): boolean {
        return this.activeByUser.has(userId);
    }

    isOwner(userId: string, deviceId: string): boolean {
        const session = this.activeByDevice.get(deviceId);
        return session !== null && session !== undefined && session.userId === userId;
    }

    getDeviceForUser(userId: string): string | null {
        return this.activeByUser.get(userId) ?? null;
    }

    // ── Session lifecycle ────────────────────────────────────────

    async open(userId: string, deviceId: string): Promise<ActiveSession> {
        const existing = this.activeByDevice.get(deviceId);
        if (existing) {
            if (existing.userId === userId) {
                return existing;
            }
            throw { statusCode: 409, message: 'Device is already claimed by another user' };
        }

        const existingDevice = this.activeByUser.get(userId);
        if (existingDevice && existingDevice !== deviceId) {
            throw { statusCode: 409, message: 'User already has an active session on another device' };
        }

        const now = new Date().toISOString();

        const { rows } = await query<{ id: string }>(
            `INSERT INTO public.sessions (device_id, user_id, started_at)
             VALUES ($1, $2, $3)
             RETURNING id`,
            [deviceId, userId, now]
        );

        const session: ActiveSession = {
            sessionId: rows[0].id,
            userId,
            deviceId,
            connectedAt: now,
        };

        this.activeByDevice.set(deviceId, session);
        this.activeByUser.set(userId, deviceId);

        deviceService.setDesired(deviceId, { mode: 'manual' });
        this.emit('session_change', deviceId, session);

        logService.info('mobile', 'session', `Manual control session started on device ${deviceId}`, { userId });

        return session;
    }

    close(userId: string, reason: string): void {
        const deviceId = this.activeByUser.get(userId);
        if (!deviceId) return;

        const session = this.activeByDevice.get(deviceId);
        if (!session || session.userId !== userId) return;

        this.cancelGracePeriod(deviceId);

        this.activeByDevice.delete(deviceId);
        this.activeByUser.delete(userId);

        deviceService.resetDesired(deviceId);
        if (this.mqttPublishStop) {
            this.mqttPublishStop();
        }

        this.emit('session_change', deviceId, null);

        logService.info('mobile', 'session', `Manual control session closed on device ${deviceId}`, { userId, reason });

        query(
            'UPDATE public.sessions SET ended_at = $1, end_reason = $2 WHERE id = $3',
            [new Date().toISOString(), reason, session.sessionId]
        ).catch((err) => {
            console.error(`SessionService: Failed to close session ${session.sessionId} in DB:`, err);
        });
    }

    // ── Grace period ─────────────────────────────────────────────

    startGracePeriod(deviceId: string): void {
        if (this.graceTimers.has(deviceId)) return;

        const session = this.activeByDevice.get(deviceId);
        if (!session) return;

        console.log(`⏱️ SessionService: Grace period started for device ${deviceId} (${GRACE_PERIOD_MS}ms)`);
        logService.warn('system', 'session', `Websocket disconnected. Grace period started for device ${deviceId}`);

        const timer = setTimeout(() => {
            this.graceTimers.delete(deviceId);
            console.log(`⏱️ SessionService: Grace period expired for device ${deviceId} — closing session.`);
            logService.error('system', 'session', `Grace period expired for device ${deviceId} — closing session.`);
            this.close(session.userId, 'timeout');
        }, GRACE_PERIOD_MS);

        this.graceTimers.set(deviceId, timer);
    }

    cancelGracePeriod(deviceId: string): void {
        const timer = this.graceTimers.get(deviceId);
        if (timer) {
            clearTimeout(timer);
            this.graceTimers.delete(deviceId);
            console.log(`⏱️ SessionService: Grace period cancelled for device ${deviceId}`);
            logService.info('system', 'session', `Websocket reconnected. Grace period cancelled for device ${deviceId}`);
        }
    }

    // ── Startup cleanup ──────────────────────────────────────────

    async closeOrphaned(): Promise<void> {
        try {
            const { rowCount } = await query(
                `UPDATE public.sessions
                 SET ended_at = NOW(), end_reason = 'server_restart'
                 WHERE ended_at IS NULL`
            );
            const count = rowCount ?? 0;
            if (count > 0) {
                console.log(`🧹 SessionService: Closed ${count} orphaned session(s) from previous run.`);
                logService.info('system', 'session', `Closed ${count} orphaned session(s) from previous run.`);
            }
        } catch (error) {
            console.error('SessionService: Failed to close orphaned sessions:', error);
        }
    }
}

export const sessionService = new SessionService();
