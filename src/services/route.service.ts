import 'dotenv/config';
import { query } from '../db/pool';
import { deviceService } from './device.service';
import { sessionService } from './session.service';
import { logService } from './log.service';

export interface RouteRecord {
    id: string;
    device_id: string;
    created_by: string;
    name: string;
    waypoints: Array<{ lat: number; lng: number }>;
    status: 'draft' | 'active' | 'completed' | 'aborted';
    created_at: string;
    dispatched_at: string | null;
    completed_at: string | null;
}

export class RouteService {
    private activeRoutes: Map<string, { routeId: string; prevAutopilotActive: boolean | null }> = new Map();

    // ── Dispatch ─────────────────────────────────────────────────

    async dispatch(routeId: string, userId: string): Promise<RouteRecord> {
        const { rows: routeRows } = await query<RouteRecord>(
            'SELECT * FROM public.routes WHERE id = $1 LIMIT 1',
            [routeId]
        );
        const route = routeRows[0];

        if (!route) {
            throw { statusCode: 404, message: 'Route not found' };
        }

        if (route.created_by !== userId) {
            throw { statusCode: 403, message: 'Not the owner of this route' };
        }

        if (route.status !== 'draft' && route.status !== 'aborted') {
            throw { statusCode: 409, message: `Route status is '${route.status}', must be 'draft' or 'aborted'` };
        }

        const { rows: activeRows } = await query<{ id: string }>(
            `SELECT id FROM public.routes WHERE device_id = $1 AND status = 'active' LIMIT 1`,
            [route.device_id]
        );

        if (activeRows.length > 0) {
            throw { statusCode: 409, message: 'Device already has an active route' };
        }

        if (!sessionService.isOwner(userId, route.device_id)) {
            throw { statusCode: 403, message: 'No active session on this device. Open a session first.' };
        }

        const now = new Date().toISOString();

        const { rows: updatedRows } = await query<RouteRecord>(
            `UPDATE public.routes
             SET status = 'active', dispatched_at = $1
             WHERE id = $2
             RETURNING *`,
            [now, routeId]
        );
        const updated = updatedRows[0];

        deviceService.publishRoute(route.device_id, 'start', route.waypoints);

        this.activeRoutes.set(route.device_id, {
            routeId,
            prevAutopilotActive: null,
        });

        console.log(`🗺️ RouteService: Dispatched route ${routeId} on device ${route.device_id}`);
        logService.info('mobile', 'route', `Dispatched route ${route.name}`, { routeId, deviceId: route.device_id });

        return updated;
    }

    // ── Stop / Abort ─────────────────────────────────────────────

    async abort(routeId: string, userId: string): Promise<void> {
        const { rows } = await query<RouteRecord>(
            'SELECT * FROM public.routes WHERE id = $1 LIMIT 1',
            [routeId]
        );
        const route = rows[0];

        if (!route) {
            throw { statusCode: 404, message: 'Route not found' };
        }

        if (route.created_by !== userId) {
            throw { statusCode: 403, message: 'Not the owner of this route' };
        }

        if (route.status !== 'active') {
            throw { statusCode: 409, message: 'Route is not active' };
        }

        await query(`UPDATE public.routes SET status = 'aborted' WHERE id = $1`, [routeId]);

        deviceService.publishRoute(route.device_id, 'stop');
        this.activeRoutes.delete(route.device_id);

        console.log(`🗺️ RouteService: Aborted route ${routeId} on device ${route.device_id}`);
        logService.warn('mobile', 'route', `Aborted route ${route.name}`, { routeId, deviceId: route.device_id });
    }

    // ── Telemetry completion detection ───────────────────────────

    onTelemetry(deviceId: string, reported: Record<string, any>): void {
        const tracked = this.activeRoutes.get(deviceId);
        if (!tracked) return;

        const currentAutopilotActive = reported.autopilot_active;
        if (currentAutopilotActive === undefined) return;

        const current = Boolean(currentAutopilotActive);
        const prev = tracked.prevAutopilotActive;
        tracked.prevAutopilotActive = current;

        if (prev === true && current === false) {
            console.log(`🗺️ RouteService: autopilot_active went false for device ${deviceId} — completing route ${tracked.routeId}`);
            logService.info('system', 'route', `Autopilot deactivated on device — completing route`, {
                routeId: tracked.routeId,
                deviceId,
            });

            const routeId = tracked.routeId;
            this.activeRoutes.delete(deviceId);
            deviceService.resetDesired(deviceId);

            query(
                `UPDATE public.routes SET status = 'completed', completed_at = $1 WHERE id = $2`,
                [new Date().toISOString(), routeId]
            ).catch((error) => {
                console.error(`RouteService: Failed to mark route ${routeId} as completed:`, error);
            });
        }
    }

    // ── CRUD (DB) ────────────────────────────────────────────────

    async create(
        deviceId: string,
        userId: string,
        name: string,
        waypoints: Array<{ lat: number; lng: number }>
    ): Promise<RouteRecord> {
        const { rows } = await query<RouteRecord>(
            `INSERT INTO public.routes (device_id, created_by, name, waypoints, status)
             VALUES ($1, $2, $3, $4::jsonb, 'draft')
             RETURNING *`,
            [deviceId, userId, name, JSON.stringify(waypoints)]
        );
        return rows[0];
    }

    async getById(routeId: string): Promise<RouteRecord | null> {
        const { rows } = await query<RouteRecord>(
            'SELECT * FROM public.routes WHERE id = $1 LIMIT 1',
            [routeId]
        );
        return rows[0] ?? null;
    }

    async list(
        filters?: { device_id?: string; status?: string },
        pagination?: { limit?: number; offset?: number }
    ): Promise<{ data: RouteRecord[]; count: number }> {
        const conditions: string[] = [];
        const params: any[] = [];
        let idx = 1;

        if (filters?.device_id) {
            conditions.push(`device_id = $${idx++}`);
            params.push(filters.device_id);
        }
        if (filters?.status) {
            conditions.push(`status = $${idx++}`);
            params.push(filters.status);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const limit = pagination?.limit || 50;
        const offset = pagination?.offset || 0;

        const [countRes, dataRes] = await Promise.all([
            query<{ total: number }>(
                `SELECT COUNT(*)::int AS total FROM public.routes ${whereClause}`,
                params
            ),
            query<RouteRecord>(
                `SELECT * FROM public.routes ${whereClause}
                 ORDER BY created_at DESC
                 LIMIT $${idx} OFFSET $${idx + 1}`,
                [...params, limit, offset]
            ),
        ]);

        return {
            data: dataRes.rows,
            count: countRes.rows[0]?.total ?? 0,
        };
    }

    async deleteDraft(routeId: string, userId: string): Promise<void> {
        const { rows } = await query<RouteRecord>(
            'SELECT * FROM public.routes WHERE id = $1 LIMIT 1',
            [routeId]
        );
        const route = rows[0];

        if (!route) {
            throw { statusCode: 404, message: 'Route not found' };
        }

        if (route.created_by !== userId) {
            throw { statusCode: 403, message: 'Not the owner of this route' };
        }

        if (route.status !== 'draft') {
            throw { statusCode: 409, message: 'Only draft routes can be deleted' };
        }

        await query('DELETE FROM public.routes WHERE id = $1', [routeId]);
    }
}

export const routeService = new RouteService();
