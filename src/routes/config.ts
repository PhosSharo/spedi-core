import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { configService } from '../services/config.service';
import { mqttService } from '../services/mqtt.service';

const ErrorResponse = {
    type: 'object',
    properties: {
        error: { type: 'string' },
    },
};

// ── System Endpoints (immutable, deployment-derived) ──────────────────

/** Keys that should not be editable via the dashboard config table. */
const IMMUTABLE_KEYS = ['mqtt_broker_host', 'mqtt_broker_port'];

interface SystemEndpoint {
    label: string;
    value: string;
}

/** Lazily computed and cached. Refreshed only on explicit call to rebuildCache(). */
let cachedSystemEndpoints: SystemEndpoint[] | null = null;

function isLocalHostUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    } catch {
        return false;
    }
}

function getRequestApiBase(request?: FastifyRequest): string | null {
    if (!request) return null;
    const forwardedHost = (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
    const host = forwardedHost || request.headers.host;
    if (!host) return null;
    const hostWithoutPort = host.split(':')[0];
    if (!hostWithoutPort || hostWithoutPort === 'localhost' || hostWithoutPort === '127.0.0.1') {
        return null;
    }
    const forwardedProto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
    const proto = forwardedProto || request.protocol || 'http';
    return `${proto}://${host}`;
}

function buildSystemEndpoints(request?: FastifyRequest): SystemEndpoint[] {
    const publicDomain = (process.env.PUBLIC_DOMAIN || '').trim();
    const configuredApiUrl = (process.env.PUBLIC_API_URL || process.env.NEXT_PUBLIC_API_URL || '').trim();
    const requestApiBase = getRequestApiBase(request);

    const nonLocalConfiguredUrl =
        configuredApiUrl && !isLocalHostUrl(configuredApiUrl) ? configuredApiUrl : '';

    const apiBase = (
        nonLocalConfiguredUrl ||
        (publicDomain ? (/^https?:\/\//i.test(publicDomain) ? publicDomain : `https://${publicDomain}`) : '') ||
        requestApiBase ||
        configuredApiUrl ||
        `http://127.0.0.1:${process.env.PORT || 3000}`
    ).replace(/\/+$/, '');

    const wsBase = apiBase.replace(/^http/, 'ws');

    const rawDbHost = configService.get('mqtt_broker_host')?.trim();
    const cleanDbHost = rawDbHost && !rawDbHost.endsWith('.railway.internal') && !rawDbHost.endsWith('.rlwy.net')
        ? rawDbHost
        : undefined;

    const mqttInternalHost = (process.env.MQTT_HOST || process.env.MQTT_BROKER_HOST || '').trim() || cleanDbHost || 'mosquitto';
    const mqttInternalPort = (process.env.MQTT_PORT || process.env.MQTT_BROKER_PORT || '').trim() || configService.get('mqtt_broker_port') || '1883';

    let derivedHostFromApi = '';
    try {
        const parsedApi = new URL(apiBase);
        if (parsedApi.hostname && parsedApi.hostname !== '127.0.0.1' && parsedApi.hostname !== 'localhost') {
            derivedHostFromApi = parsedApi.hostname;
        }
    } catch {
        // Ignore invalid URL
    }

    const derivedPublicHost = publicDomain
        ? publicDomain.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0]
        : derivedHostFromApi;
    const mqttPublicHost = (process.env.MQTT_PUBLIC_HOST || '').trim() || derivedPublicHost || mqttInternalHost;
    const mqttPublicPort = (process.env.MQTT_PUBLIC_PORT || '').trim() || mqttInternalPort;
    const mqttServerUser = (process.env.MQTT_USERNAME || 'server').trim();

    return [
        { label: 'REST API Base', value: apiBase },
        { label: 'SSE Event Stream', value: `${apiBase}/events?token=<JWT>` },
        { label: 'WebSocket Control', value: `${wsBase}/control?token=<JWT>` },
        { label: 'MQTT Public Endpoint', value: `${mqttPublicHost} : ${mqttPublicPort}` },
        { label: 'MQTT Internal Broker', value: `${mqttInternalHost} : ${mqttInternalPort}` },
        { label: 'MQTT Device User', value: 'device (configured in mosquitto/passwd)' },
        { label: 'MQTT Server User', value: `${mqttServerUser} (configured via MQTT_USERNAME)` },
    ];
}

function getSystemEndpoints(request?: FastifyRequest): SystemEndpoint[] {
    if (!cachedSystemEndpoints || request) {
        return buildSystemEndpoints(request);
    }
    return cachedSystemEndpoints;
}

function rebuildSystemEndpointsCache(): void {
    cachedSystemEndpoints = buildSystemEndpoints();
}

const ConfigEntry = {
    type: 'object',
    properties: {
        id: { type: 'number', example: 1 },
        key: { type: 'string', example: 'telemetry_interval_ms' },
        value: { type: 'string', example: '1000' },
        description: { type: 'string', nullable: true, example: 'Frequency of telemetry updates from the device' },
        updated_at: { type: 'string', format: 'date-time', example: '2024-03-20T14:30:00.000Z' },
        updated_by: { type: 'string', format: 'uuid', nullable: true, example: 'd3b07384-d990-4e92-a034-927395c966f3' },
    },
};

export default async function configRoutes(fastify: FastifyInstance) {
    /**
     * GET /config
     */
    fastify.get('/config', {
        onRequest: [fastify.authenticate],
        schema: {
            tags: ['Config'],
            summary: 'Get all configuration entries',
            description: 'Returns all system configuration key-value pairs, immutable keys list, and deployment-derived system endpoints. Superuser only.',
            security: [{ BearerAuth: [] }],
            response: {
                200: {
                    type: 'object',
                    properties: {
                        config: { type: 'array', items: ConfigEntry },
                        immutableKeys: { type: 'array', items: { type: 'string' } },
                        endpoints: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    label: { type: 'string' },
                                    value: { type: 'string' },
                                },
                            },
                        },
                    },
                },
                403: ErrorResponse,
            },
        },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user;
        if (!user || !user.is_superuser) {
            return reply.status(403).send({ error: 'Forbidden: Superuser access required' });
        }
        const config = configService.getAll();
        
        // Ensure camera channel is visible in the list even if not in DB yet
        if (!config.find(c => c.key === 'mqtt_topic_camera')) {
            config.push({
                id: -1,
                key: 'mqtt_topic_camera',
                value: 'spedi/vehicle/camera',
                description: 'MQTT topic for camera stream (read/write)',
                updated_at: new Date().toISOString(),
                updated_by: null
            });
        }

        return {
            config,
            immutableKeys: IMMUTABLE_KEYS,
            endpoints: getSystemEndpoints(request),
        };
    });



    /**
     * PUT /config
     */
    fastify.put('/config', {
        onRequest: [fastify.authenticate],
        schema: {
            tags: ['Config'],
            summary: 'Update configuration entries',
            description: 'Batch-updates configuration key-value pairs. Superuser only.',
            security: [{ BearerAuth: [] }],
            body: {
                type: 'object',
                required: ['updates'],
                properties: {
                    updates: {
                        type: 'array',
                        items: {
                            type: 'object',
                            required: ['key', 'value'],
                            properties: {
                                original_key: { type: 'string' },
                                key: { type: 'string' },
                                value: { type: 'string' },
                            },
                        },
                    },
                },
                example: {
                    updates: [
                        { key: "telemetry_interval_ms", value: "1000" }
                    ]
                }
            },
            response: {
                200: {
                    type: 'object',
                    properties: {
                        success: { type: 'boolean' },
                        reloaded: { type: 'boolean' },
                    },
                },
                400: ErrorResponse,
                403: ErrorResponse,
                500: ErrorResponse,
            },
        },
    }, async (request: FastifyRequest, reply: FastifyReply) => {
        const user = request.user;
        if (!user || !user.is_superuser) {
            return reply.status(403).send({ error: 'Forbidden: Superuser access required' });
        }

        const { updates } = request.body as { updates: { original_key?: string; key: string; value: string }[] };

        if (!updates || !Array.isArray(updates)) {
            return reply.status(400).send({ error: 'Invalid payload: updates must be an array' });
        }

        try {
            const result = await configService.update(updates, user.id);
            // Bust the system endpoints cache so the next fetch picks up any changes
            rebuildSystemEndpointsCache();
            if (result.mqttNeedsReload) {
                mqttService.reload().catch(err => request.log.error(err, 'Failed to reload MQTT service'));
            }
            return { success: true, reloaded: true };
        } catch (err) {
            request.log.error(err);
            return reply.status(500).send({ error: 'Failed to update configuration' });
        }
    });
}
