#!/bin/sh
# Runs once, when the database volume is first created. Makes a database owner shaped like Neon's: NOT a superuser,
# able to create roles, and able to bypass row security (Neon's owner inherits BYPASSRLS), because migrations and the
# provisioning tool write rows before any tenant context exists. Migrations create stayops_app and stayops_lookup
# themselves; StayOps runs as stayops_app, which cannot bypass row security. The superuser stays inside the
# container, for backups only.
set -eu
psql -v ON_ERROR_STOP=1 --username postgres <<SQL
CREATE ROLE stayops_owner LOGIN NOSUPERUSER CREATEROLE NOCREATEDB BYPASSRLS PASSWORD '${STAYOPS_OWNER_DB_PASSWORD}';
CREATE DATABASE stayops OWNER stayops_owner;
SQL
psql -v ON_ERROR_STOP=1 --username postgres --dbname stayops <<SQL
ALTER SCHEMA public OWNER TO stayops_owner;
SQL
