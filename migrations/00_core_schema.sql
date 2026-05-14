-- ============================================================
-- Simplex CRM Core — Base Schema Migration
-- ============================================================
-- This migration creates the foundational tables required by the
-- crm-core library. Application-specific tables should be added
-- in separate migration files by the consuming application.
--
-- Tables:
--   organizations, users, user_settings, mfa_sessions,
--   impersonation_sessions, user_sessions, session_audit_log,
--   roles, support_staff, organization_encryption_key_history,
--   cache_store, rate_limit_entries
-- ============================================================

-- Organizations (tenants)
CREATE TABLE IF NOT EXISTS organizations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100),
  primary_email VARCHAR(255),
  phone VARCHAR(50),
  address TEXT,
  city VARCHAR(100),
  state VARCHAR(100),
  zip VARCHAR(20),
  country VARCHAR(100) DEFAULT 'US',
  timezone VARCHAR(100) DEFAULT 'America/New_York',
  logo_url TEXT,
  website VARCHAR(255),

  -- Subscription / billing
  plan VARCHAR(50) DEFAULT 'free',
  max_seats INTEGER DEFAULT 5,
  storage_quota_gb NUMERIC(10,2) DEFAULT 1.0,

  -- Session policy
  session_policy VARCHAR(50) DEFAULT 'single',
  max_sessions_per_user INTEGER DEFAULT 1,

  -- Encryption keys (encrypted with master key)
  encryption_key_ciphertext TEXT,
  encryption_key_iv TEXT,
  encryption_key_tag TEXT,
  encryption_key_version INTEGER DEFAULT 0,
  encryption_key_created_at TIMESTAMPTZ,
  encryption_key_rotated_at TIMESTAMPTZ,

  -- Soft delete
  deleted_at TIMESTAMPTZ,
  deleted_by INTEGER,

  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- Users
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  password_hash TEXT NOT NULL,
  must_change_password BOOLEAN DEFAULT FALSE,
  password_changed_at TIMESTAMPTZ,
  role VARCHAR(50) DEFAULT 'employee',
  role_id INTEGER,
  full_name VARCHAR(255) DEFAULT '',
  phone VARCHAR(50) DEFAULT '',
  job_title VARCHAR(255) DEFAULT '',
  organization_id INTEGER REFERENCES organizations(id),
  account_class VARCHAR(50) DEFAULT 'subscriber',
  is_superadmin BOOLEAN DEFAULT FALSE,
  is_support_staff BOOLEAN DEFAULT FALSE,
  is_subscription_owner BOOLEAN DEFAULT FALSE,
  mfa_enabled BOOLEAN DEFAULT FALSE,
  mfa_secret TEXT,
  oauth_provider VARCHAR(50),
  token_ciphertext TEXT,
  token_iv TEXT,
  token_tag TEXT,
  current_session_key VARCHAR(128),
  current_session_key_updated_at TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_org ON users(organization_id);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

-- Unique email per org (allows same email in different orgs)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_users_email_org'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT uq_users_email_org UNIQUE (email, organization_id);
  END IF;
END $$;

-- User settings
CREATE TABLE IF NOT EXISTS user_settings (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  timezone VARCHAR(100) DEFAULT 'America/New_York',
  locale VARCHAR(20) DEFAULT 'en-US',
  theme VARCHAR(20) DEFAULT 'system',
  notifications_enabled BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id)
);

-- MFA sessions (temporary tokens for login MFA / enrollment)
CREATE TABLE IF NOT EXISTS mfa_sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token VARCHAR(255) NOT NULL UNIQUE,
  type VARCHAR(20) NOT NULL DEFAULT 'login',
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_mfa_sessions_token ON mfa_sessions(token);

-- Impersonation sessions
CREATE TABLE IF NOT EXISTS impersonation_sessions (
  id SERIAL PRIMARY KEY,
  admin_user_id INTEGER NOT NULL REFERENCES users(id),
  impersonated_user_id INTEGER NOT NULL REFERENCES users(id),
  session_token VARCHAR(255) NOT NULL UNIQUE,
  started_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  ended_at TIMESTAMPTZ,
  reason TEXT
);

-- User sessions
CREATE TABLE IF NOT EXISTS user_sessions (
  id SERIAL PRIMARY KEY,
  session_id VARCHAR(128) NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id INTEGER REFERENCES organizations(id),
  device_fingerprint VARCHAR(128),
  ip_address VARCHAR(128),
  user_agent TEXT,
  access_token_hash VARCHAR(128),
  session_key VARCHAR(128),
  is_active BOOLEAN DEFAULT TRUE,
  last_activity TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason VARCHAR(100),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, is_active);
CREATE INDEX IF NOT EXISTS idx_user_sessions_session_id ON user_sessions(session_id);

-- Session audit log
CREATE TABLE IF NOT EXISTS session_audit_log (
  id SERIAL PRIMARY KEY,
  session_id VARCHAR(128),
  user_id INTEGER,
  action VARCHAR(50) NOT NULL,
  ip_address VARCHAR(128),
  user_agent TEXT,
  details JSONB,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_session_audit_user ON session_audit_log(user_id);

-- Roles
CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER REFERENCES organizations(id),
  name VARCHAR(100) NOT NULL,
  slug VARCHAR(100) NOT NULL,
  description TEXT,
  permissions JSONB DEFAULT '[]'::jsonb,
  is_system BOOLEAN DEFAULT FALSE,
  mfa_required BOOLEAN DEFAULT TRUE,
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_roles_org ON roles(organization_id);

-- Support staff table
CREATE TABLE IF NOT EXISTS support_staff (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permissions JSONB DEFAULT '{}'::jsonb,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id)
);

-- Organization encryption key history (for key rotation)
CREATE TABLE IF NOT EXISTS organization_encryption_key_history (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  key_version INTEGER NOT NULL,
  key_ciphertext TEXT NOT NULL,
  key_iv TEXT NOT NULL,
  key_tag TEXT NOT NULL,
  rotated_by_user_id INTEGER REFERENCES users(id),
  retired_at TIMESTAMPTZ,
  reason VARCHAR(100),
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_org_key_history ON organization_encryption_key_history(organization_id, key_version);

-- Cache store (PostgreSQL-backed cache)
CREATE TABLE IF NOT EXISTS cache_store (
  key VARCHAR(512) PRIMARY KEY,
  value JSONB,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_cache_expires ON cache_store(expires_at) WHERE expires_at IS NOT NULL;

-- Rate limit entries
CREATE TABLE IF NOT EXISTS rate_limit_entries (
  id SERIAL PRIMARY KEY,
  key VARCHAR(512) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_key ON rate_limit_entries(key);
CREATE INDEX IF NOT EXISTS idx_rate_limit_cleanup ON rate_limit_entries(created_at);

-- TOS tracking
CREATE TABLE IF NOT EXISTS tos_versions (
  id SERIAL PRIMARY KEY,
  version VARCHAR(20) NOT NULL UNIQUE,
  published_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  content_hash VARCHAR(128),
  notes TEXT
);

CREATE TABLE IF NOT EXISTS tos_acceptances (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  tos_version_id INTEGER NOT NULL REFERENCES tos_versions(id),
  accepted_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
  ip_address VARCHAR(128),
  user_agent TEXT,
  UNIQUE(user_id, tos_version_id)
);

-- Security audit log
CREATE TABLE IF NOT EXISTS security_audit_log (
  id SERIAL PRIMARY KEY,
  event_type VARCHAR(100) NOT NULL,
  severity VARCHAR(20) DEFAULT 'info',
  user_id INTEGER,
  user_email VARCHAR(255),
  organization_id INTEGER,
  resource_type VARCHAR(100),
  resource_id VARCHAR(100),
  action VARCHAR(100),
  ip_address VARCHAR(128),
  user_agent TEXT,
  details JSONB,
  was_blocked BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_event ON security_audit_log(event_type);
CREATE INDEX IF NOT EXISTS idx_audit_user ON security_audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_org ON security_audit_log(organization_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON security_audit_log(created_at);

-- Sensitive data access log
CREATE TABLE IF NOT EXISTS sensitive_data_access_log (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER,
  user_id INTEGER,
  action VARCHAR(50) NOT NULL,
  table_name VARCHAR(100),
  record_id VARCHAR(100),
  reason TEXT,
  created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sensitive_access_org ON sensitive_data_access_log(organization_id);

-- Schema-per-tenant helper function
CREATE OR REPLACE FUNCTION create_organization_schema(org_id INTEGER)
RETURNS VOID AS $$
DECLARE
  schema_name TEXT;
BEGIN
  schema_name := 'org_' || org_id;
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', schema_name);
END;
$$ LANGUAGE plpgsql;
