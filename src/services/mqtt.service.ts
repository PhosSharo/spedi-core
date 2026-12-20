import mqtt, { MqttClient, IClientOptions } from 'mqtt';
import { EventEmitter } from 'events';
import { configService } from './config.service';
import { logService } from './log.service';

/**
 * MqttService — Infrastructure wrapper around MQTT.js.
 *
 * Reads broker address/port and topic names from ConfigService.
 * Authenticates using env-level credentials (MQTT_USERNAME / MQTT_PASSWORD).
 * Reconnects with exponential backoff (1s → 30s ceiling).
 * Re-subscribes to all topics on reconnect.
 * Emits device_online / device_offline signals.
 *
 * The server is the sole legitimate MQTT publisher to command topics.
 */

// Known config keys from the config table
const KEY_BROKER_HOST = 'mqtt_broker_host';
const KEY_BROKER_PORT = 'mqtt_broker_port';
const KEY_TOPIC_JOYSTICK = 'mqtt_topic_joystick';
const KEY_TOPIC_ROUTE = 'mqtt_topic_route';
const KEY_TOPIC_STATUS = 'mqtt_topic_status';
const KEY_TOPIC_CAMERA = 'mqtt_topic_camera';

export type MqttMessageHandler = (topic: string, payload: Buffer) => void;

export class MqttService extends EventEmitter {
    private client: MqttClient | null = null;
    private subscribeTopics: string[] = [];
    private messageHandler: MqttMessageHandler | null = null;

    // Backoff state
    private reconnectAttempts = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private manualDisconnect = false;
    private readonly BACKOFF_BASE_MS = 1000;
    private readonly BACKOFF_CEILING_MS = 30000;

    // Topic cache — populated from ConfigService at connect()
    private topicJoystick = '';
    private topicRoute = '';
    private topicStatus = '';
    public topicCamera = '';

    /**
     * Connect to the MQTT broker.
     * Must be called AFTER configService.load() has completed.
     */
    async connect(): Promise<void> {
        this.manualDisconnect = false;

        // Prefer explicit environment variables (essential on Docker/VPS or when migrating off legacy DB values)
        const envHost = (process.env.MQTT_HOST || process.env.MQTT_BROKER_HOST || '').trim();
        const envPort = (process.env.MQTT_PORT || process.env.MQTT_BROKER_PORT || '').trim();
        const dbHost = configService.get(KEY_BROKER_HOST)?.trim();
        const dbPort = configService.get(KEY_BROKER_PORT)?.trim();

        const isLegacyRailwayHost = Boolean(
            dbHost && (dbHost.endsWith('.railway.internal') || dbHost.endsWith('.rlwy.net'))
        );
        if (isLegacyRailwayHost && !envHost) {
            console.warn(
                `⚠️ MqttService: Ignoring legacy Railway broker host "${dbHost}" in DB config. Set MQTT_HOST in .env or update "${KEY_BROKER_HOST}" in the config table.`
            );
        }

        const host = envHost || (!isLegacyRailwayHost ? dbHost : undefined) || process.env.MQTT_PUBLIC_HOST?.trim() || 'mosquitto';
        const port = envPort || (!isLegacyRailwayHost ? dbPort : undefined) || process.env.MQTT_PUBLIC_PORT?.trim() || dbPort || '1883';

        if (!host || !port) {
            throw new Error(
                `MqttService: Missing broker config. Set MQTT_HOST/MQTT_PORT in .env or ensure "${KEY_BROKER_HOST}" and "${KEY_BROKER_PORT}" exist in the config table.`
            );
        }

        // Cache topic names
        this.topicJoystick = configService.get(KEY_TOPIC_JOYSTICK) || 'spedi/vehicle/joystick';
        this.topicRoute = configService.get(KEY_TOPIC_ROUTE) || 'spedi/vehicle/route';
        this.topicStatus = configService.get(KEY_TOPIC_STATUS) || 'spedi/vehicle/status';
        this.topicCamera = configService.get(KEY_TOPIC_CAMERA) || 'spedi/vehicle/camera';

        // Topics the server subscribes to (read-only per ACL)
        this.subscribeTopics = [this.topicStatus, this.topicCamera];

        // Connection credentials from environment (connection-level secrets)
        const username = process.env.MQTT_USERNAME || 'server';
        const password = process.env.MQTT_PASSWORD || '';

        const brokerUrl = `mqtt://${host}:${port}`;

        const options: IClientOptions = {
            username,
            password,
            clientId: `spedi-server-${Date.now()}`,
            clean: true,
            keepalive: Number(process.env.MQTT_KEEPALIVE_SEC) || 30,
            // Disable mqtt.js built-in reconnect — we handle it manually
            // for controlled exponential backoff with ceiling
            reconnectPeriod: 0,
            connectTimeout: 10000,
        };

        console.log(`🔌 MqttService: Connecting to ${brokerUrl}...`);

        return new Promise((resolve, reject) => {
            this.client = mqtt.connect(brokerUrl, options);

            this.client.on('connect', () => {
                this.reconnectAttempts = 0;
                logService.info('system', 'connection', `Connected to MQTT broker: ${host}:${port}`);
                console.log(`✅ MqttService: Connected to ${brokerUrl}`);
                this.subscribeAll();
                this.emit('device_online');
                resolve();
            });

            this.client.on('message', (topic: string, payload: Buffer) => {
                if (this.messageHandler) {
                    this.messageHandler(topic, payload);
                }
            });

            this.client.on('close', () => {
                if (this.manualDisconnect) return;
                logService.warn('system', 'connection', 'MQTT Connection closed. Will attempt reconnect.');
                console.warn('⚠️ MqttService: Connection closed.');
                this.emit('device_offline');
                this.scheduleReconnect(brokerUrl, options);
            });

            this.client.on('error', (err: Error) => {
                logService.error('system', 'connection', 'MQTT Connection error', { error: err.message });
                console.error('❌ MqttService: Connection error:', err.message);
                // Don't reject after initial connect succeeds
            });

            // Timeout for first connect
            setTimeout(() => {
                if (!this.client?.connected) {
                    const msg = `MqttService: Initial connection to ${brokerUrl} timed out. Proceeding anyway.`;
                    console.warn(`⚠️ ${msg}`);
                    resolve(); // Resolve anyway so the server can start without MQTT
                }
            }, 3000);
        });
    }

    /**
     * Register the handler that receives all incoming MQTT messages.
     * Typically TelemetryService.ingest().
     */
    onMessage(handler: MqttMessageHandler): void {
        this.messageHandler = handler;
    }

    /**
     * Publish a joystick command. QoS 0 — fire and forget, zero awaits.
     * This is the hot path. No database, no validation beyond what the caller does.
     */
    publishJoystick(payload: { throttle: number; steering: number }): void {
        if (!this.client?.connected) {
            console.warn('MqttService: Cannot publish joystick — not connected.');
            return;
        }
        this.client.publish(
            this.topicJoystick,
            JSON.stringify(payload),
            { qos: 0 }
        );
    }

    /**
     * Publish a route command. QoS 1 — at-least-once delivery.
     * Route dispatch is infrequent and must arrive reliably.
     */
    publishRoute(action: string, waypoints?: Array<{ lat: number; lng: number }>): void {
        if (!this.client?.connected) {
            console.warn('MqttService: Cannot publish route — not connected.');
            return;
        }
        const message = JSON.stringify({ action, waypoints: waypoints || [] });
        this.client.publish(
            this.topicRoute,
            message,
            { qos: 1 }
        );
    }

    /**
     * Generic publish for any topic. Used by higher-level services
     * when they need to send non-standard messages.
     */
    publish(topic: string, message: string, qos: 0 | 1 = 0): void {
        if (!this.client?.connected) {
            console.warn(`MqttService: Cannot publish to ${topic} — not connected.`);
            return;
        }
        this.client.publish(topic, message, { qos });
    }

    /**
     * Getter for cached topic names — other services read these
     * without needing to know the config keys.
     */
    get topics() {
        return {
            joystick: this.topicJoystick,
            route: this.topicRoute,
            status: this.topicStatus,
        };
    }

    /**
     * Whether the MQTT client is currently connected.
     */
    get isConnected(): boolean {
        return this.client?.connected ?? false;
    }

    /**
     * Graceful shutdown. Called on server close.
     */
    async disconnect(): Promise<void> {
        this.manualDisconnect = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.client) {
            const clientToClose = this.client;
            this.client = null;
            return new Promise((resolve) => {
                clientToClose.end(false, {}, () => {
                    console.log('🔌 MqttService: Disconnected.');
                    resolve();
                });
            });
        }
    }

    /**
     * Hot-reload: reconnect with new config values.
     * Called by ConfigService when MQTT-related keys change via PUT /config.
     */
    async reload(): Promise<void> {
        console.log('🔄 MqttService: Reloading with new config...');
        await this.disconnect();
        this.reconnectAttempts = 0;
        await this.connect();
    }

    // ── Private ──────────────────────────────────────────────────

    private subscribeAll(): void {
        if (!this.client?.connected || this.subscribeTopics.length === 0) return;

        this.client.subscribe(this.subscribeTopics, { qos: 1 }, (err, granted) => {
            if (err) {
                console.error('❌ MqttService: Subscribe failed:', err.message);
                return;
            }
            const topics = granted?.map((g) => g.topic).join(', ') || 'none';
            console.log(`📡 MqttService: Subscribed to [${topics}]`);
        });
    }

    /**
     * Exponential backoff reconnect: 1s, 2s, 4s, 8s, 16s, 30s, 30s, ...
     */
    private scheduleReconnect(brokerUrl: string, options: IClientOptions): void {
        if (this.manualDisconnect) return;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }

        const delay = Math.min(
            this.BACKOFF_BASE_MS * Math.pow(2, this.reconnectAttempts),
            this.BACKOFF_CEILING_MS
        );
        this.reconnectAttempts++;

        console.log(
            `🔄 MqttService: Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})...`
        );

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.manualDisconnect) return;

            if (this.client) {
                this.client.removeAllListeners();
                this.client.end(true);
            }

            this.client = mqtt.connect(brokerUrl, options);

            this.client.on('connect', () => {
                this.reconnectAttempts = 0;
                console.log(`✅ MqttService: Reconnected to ${brokerUrl}`);
                this.subscribeAll();
                this.emit('device_online');
            });

            this.client.on('message', (topic: string, payload: Buffer) => {
                if (this.messageHandler) {
                    this.messageHandler(topic, payload);
                }
            });

            this.client.on('close', () => {
                if (this.manualDisconnect) return;
                console.warn('⚠️ MqttService: Connection lost again.');
                this.emit('device_offline');
                this.scheduleReconnect(brokerUrl, options);
            });

            this.client.on('error', (err: Error) => {
                console.error('❌ MqttService: Reconnect error:', err.message);
            });
        }, delay);
    }
}

export const mqttService = new MqttService();
