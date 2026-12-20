-- =============================================================================
-- SPEDI Platform — PostgreSQL Schema & Default Configuration (PostgreSQL 16+)
-- Mounted at /docker-entrypoint-initdb.d/init.sql
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users (Self-hosted authentication & RBAC)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_superuser BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON public.users (LOWER(email));

-- 2. Devices (Physical vehicle / ESP32 registry)
CREATE TABLE IF NOT EXISTS public.devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    mqtt_client_id TEXT NOT NULL UNIQUE,
    owner_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ
);

-- 3. Sessions (Manual control mutex history)
CREATE TABLE IF NOT EXISTS public.sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at TIMESTAMPTZ,
    end_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_device_id ON public.sessions (device_id);
CREATE INDEX IF NOT EXISTS idx_sessions_open ON public.sessions (ended_at) WHERE ended_at IS NULL;

-- 4. Routes (Autonomous waypoint missions)
CREATE TABLE IF NOT EXISTS public.routes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    waypoints JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'completed', 'aborted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    dispatched_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_routes_device_status ON public.routes (device_id, status);
CREATE INDEX IF NOT EXISTS idx_routes_created_at ON public.routes (created_at DESC);

-- 5. Telemetry (Tolerant-reader raw JSONB circular buffer)
CREATE TABLE IF NOT EXISTS public.telemetry (
    id BIGSERIAL PRIMARY KEY,
    device_id UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    raw JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_device_recorded_at ON public.telemetry (device_id, recorded_at DESC);

-- 6. Config (Runtime key-value parameters with hot-reload support)
CREATE TABLE IF NOT EXISTS public.config (
    id SERIAL PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL
);

-- Seed default runtime configuration rows
INSERT INTO public.config (key, value, description)
VALUES
    ('mqtt_broker_host', 'mosquitto', 'Internal MQTT broker hostname'),
    ('mqtt_broker_port', '1883', 'Internal MQTT broker TCP port'),
    ('mqtt_topic_joystick', 'spedi/vehicle/joystick', 'MQTT command topic for manual joystick control (QoS 0)'),
    ('mqtt_topic_route', 'spedi/vehicle/route', 'MQTT command topic for autonomous route dispatch and abort (QoS 1)'),
    ('mqtt_topic_status', 'spedi/vehicle/status', 'MQTT telemetry status topic published by vehicle'),
    ('mqtt_topic_camera', 'spedi/vehicle/camera', 'MQTT camera JPEG snapshot topic published by ESP32-CAM'),
    ('joystick_timeout_ms', '2000', 'Deadman watchdog timeout (ms) before vehicle stops motors on stream loss'),
    ('telemetry_interval_ms', '1000', 'Expected vehicle telemetry reporting interval (ms)'),
    ('telemetry_max_payload_bytes', '4096', 'Maximum allowed MQTT telemetry payload size in bytes'),
    ('camera_max_payload_bytes', '256000', 'Maximum allowed MQTT camera snapshot payload size in bytes'),
    ('telemetry_field_map', '', 'Optional JSON mapping of device payload keys to shadow reported keys (empty = passthrough)')
ON CONFLICT (key) DO NOTHING;
