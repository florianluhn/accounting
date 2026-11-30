#!/usr/bin/env bash
# Update the accounting app on the Raspberry Pi.
# Safe to run again. Run it as ./scripts/update.sh from the instance directory.
# Do not source .env first: this script reads only the keys it needs, so a value
# with spaces (APP_NAME=Personal Accounting finance 2) is never executed.
# Stops this instance's backend before migrations so a running server cannot
# overwrite the database. On failure, restores the commit from before this pull.
# If that backend was already stopped, it is started again even when the rebuild
# fails, so the instance is not left down.
set -u

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info() { printf "${GREEN}%s${NC}\n" "$*"; }
warn() { printf "${YELLOW}%s${NC}\n" "$*"; }
die() { printf "${RED}%s${NC}\n" "$*" >&2; exit 1; }

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# Read one key from .env. The rest of the file is never sourced, so unquoted
# spaces in other settings cannot break this script. An already exported value
# wins, which lets a caller override one install without sourcing the file.
env_file_value() {
	local key="$1"
	local file="$ROOT/.env"
	[[ -f "$file" ]] || return 0
	local line
	line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" | tail -n 1 || true)"
	line="${line%$'\r'}"
	[[ -z "$line" ]] && return 0
	local value="${line#*=}"
	value="${value#"${value%%[![:space:]]*}"}"
	value="${value%"${value##*[![:space:]]}"}"
	if [[ ${#value} -ge 2 && "$value" == \"*\" && "$value" == *\" ]]; then
		value="${value:1:${#value}-2}"
	elif [[ ${#value} -ge 2 && "$value" == \'*\' && "$value" == *\' ]]; then
		value="${value:1:${#value}-2}"
	fi
	printf '%s' "$value"
}

if [[ -z "${PM2_BACKEND_NAME:-}" ]]; then
	PM2_BACKEND_NAME="$(env_file_value PM2_BACKEND_NAME)"
fi
if [[ -z "${PM2_FRONTEND_NAME:-}" ]]; then
	PM2_FRONTEND_NAME="$(env_file_value PM2_FRONTEND_NAME)"
fi
if [[ -z "${DATABASE_PATH:-}" ]]; then
	DATABASE_PATH="$(env_file_value DATABASE_PATH)"
fi
if [[ -z "${ATTACHMENTS_PATH:-}" ]]; then
	ATTACHMENTS_PATH="$(env_file_value ATTACHMENTS_PATH)"
fi
if [[ -z "${BACKEND_PORT:-}" ]]; then
	BACKEND_PORT="$(env_file_value BACKEND_PORT)"
fi

BACKEND_NAME="${PM2_BACKEND_NAME:-accounting-backend}"
FRONTEND_NAME="${PM2_FRONTEND_NAME:-accounting-frontend}"
# Set after `pm2 stop` of this instance. Rollback uses it to bring that process back.
backend_stopped=0

if ! git diff --quiet || ! git diff --cached --quiet; then
	die "Tracked files have local changes. Commit or stash them before updating. Untracked files such as .env and data/ are left alone."
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$ROOT/backups/pre-update-$STAMP"
LOG_DIR="$ROOT/logs"
LOG_FILE="$LOG_DIR/update-$STAMP.log"
mkdir -p "$BACKUP_DIR" "$LOG_DIR"

# Record the commit before any fetch or pull, and keep it on disk so rollback
# cannot accidentally target the commit we just pulled.
PRE_UPDATE_COMMIT="$(git rev-parse HEAD)"
printf '%s\n' "$PRE_UPDATE_COMMIT" > "$BACKUP_DIR/pre-update-commit"

exec > >(tee -a "$LOG_FILE") 2>&1

summarize_failure() {
	printf "${RED}Error summary (a11y warnings omitted). Full log: %s${NC}\n" "$LOG_FILE"
	if [[ ! -f "$LOG_FILE" ]]; then
		return
	fi
	grep -E 'error during build|Could not load|An impossible|ELIFECYCLE|npm error|Build failed|✗|fatal:|error:' "$LOG_FILE" \
		| grep -v -E 'a11y_|slot_element_deprecated|state_referenced_locally' \
		| tail -n 40 \
		|| true
	printf "${YELLOW}Full log: %s${NC}\n" "$LOG_FILE"
}

restart_accounting() {
	if ! command -v pm2 >/dev/null 2>&1; then
		warn "pm2 is not installed; not restarting anything"
		return 1
	fi
	# Re-read ecosystem.config.cjs. A plain `pm2 restart --update-env` keeps the
	# ORIGIN and BODY_SIZE_LIMIT PM2 stored on the previous start, so attachment
	# uploads stay broken. This file only defines the accounting processes.
	pm2 startOrReload ecosystem.config.cjs --update-env
}

# Vite is a devDependency. NODE_ENV=production (set in .env, and exported into
# this process if the caller sourced that file) makes npm ci omit devDependencies,
# and the build then exits with "vite: not found". Install devDependencies anyway.
# Migrations below still run with NODE_ENV=production.
install_dependencies() {
	env -u NODE_ENV npm ci --include=dev
}

start_previous_backend() {
	if [[ "$backend_stopped" != 1 ]]; then
		return 0
	fi
	if ! command -v pm2 >/dev/null 2>&1; then
		warn "pm2 is not installed; $BACKEND_NAME stays stopped"
		return 0
	fi
	warn "Starting $BACKEND_NAME again so this instance is not left down."
	pm2 start "$BACKEND_NAME" || warn "Could not start $BACKEND_NAME"
}

rollback() {
	trap - ERR
	set +e
	warn "Update failed. Returning to $PRE_UPDATE_COMMIT (the commit before this pull)."
	git reset --hard "$PRE_UPDATE_COMMIT"
	if [[ -f "$BACKUP_DIR/accounting.db" ]]; then
		mkdir -p "$ROOT/data"
		cp -a "$BACKUP_DIR/accounting.db" "${DATABASE_PATH:-$ROOT/data/accounting.db}"
		warn "Restored the database from $BACKUP_DIR/accounting.db"
	fi
	if [[ -d "$BACKUP_DIR/attachments" ]]; then
		rm -rf "${ATTACHMENTS_PATH:-$ROOT/data/attachments}"
		mkdir -p "$(dirname "${ATTACHMENTS_PATH:-$ROOT/data/attachments}")"
		cp -a "$BACKUP_DIR/attachments" "${ATTACHMENTS_PATH:-$ROOT/data/attachments}"
	fi
	if [[ -f package-lock.json ]]; then
		install_dependencies || warn "npm ci during rollback failed"
	fi
	if npm run build; then
		warn "Previous commit rebuilt. Restarting only $BACKEND_NAME and $FRONTEND_NAME."
		restart_accounting || start_previous_backend
	else
		warn "Rebuild of $PRE_UPDATE_COMMIT failed."
		start_previous_backend
	fi
	summarize_failure
	exit 1
}
trap rollback ERR

set -e
info "Log: $LOG_FILE"
info "Commit before update: $PRE_UPDATE_COMMIT"
info "Database backup is taken after the backend stops, so it includes the shutdown flush."

info "Updating main"
git fetch origin main
git checkout main
git pull --ff-only origin main
NEW_COMMIT="$(git rev-parse HEAD)"
if [[ "$NEW_COMMIT" == "$PRE_UPDATE_COMMIT" ]]; then
	info "Already at $NEW_COMMIT. No new commits; rebuilding the current checkout."
else
	info "Moved $PRE_UPDATE_COMMIT -> $NEW_COMMIT"
fi

info "Installing dependencies (including devDependencies such as vite)"
if [[ ! -f package-lock.json ]]; then
	die "package-lock.json is missing. npm ci needs it."
fi
install_dependencies

info "Building (Vite builds the browser bundle and the server bundle; both must succeed)"
npm run build

# The backend is the only process allowed to write the database. Stop it before
# migrations. apply-migrations.ts also refuses to start while a live pid holds
# the lock, including an old server that this script failed to stop.
info "Stopping $BACKEND_NAME so migrations are the only database writer"
DB_PATH="${DATABASE_PATH:-$ROOT/data/accounting.db}"
ATT_PATH="${ATTACHMENTS_PATH:-$ROOT/data/attachments}"
LOCK_PATH="${DB_PATH}.lock"
if command -v pm2 >/dev/null 2>&1; then
	if pm2 stop "$BACKEND_NAME"; then
		backend_stopped=1
	else
		warn "$BACKEND_NAME was not running"
	fi
	online_pid="$(pm2 pid "$BACKEND_NAME" 2>/dev/null | tr -cd '0-9' || true)"
	if [[ -n "$online_pid" && "$online_pid" != "0" ]] && kill -0 "$online_pid" 2>/dev/null; then
		warn "$BACKEND_NAME is still running as pid $online_pid. Refusing to migrate while it can write the database."
		false
	fi
else
	warn "pm2 is not installed; migrations will refuse to run if a live process holds $LOCK_PATH"
fi

info "Waiting for database lock $LOCK_PATH to clear"
lock_held=0
lock_pid=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
	if [[ ! -f "$LOCK_PATH" ]]; then
		lock_held=0
		break
	fi
	lock_pid="$(tr -cd '0-9' < "$LOCK_PATH" | head -c 12 || true)"
	if [[ -z "$lock_pid" ]] || ! kill -0 "$lock_pid" 2>/dev/null; then
		warn "Removing stale database lock ${LOCK_PATH} (pid ${lock_pid:-unknown} is not running)"
		rm -f "$LOCK_PATH"
		lock_held=0
		break
	fi
	lock_held=1
	sleep 1
done
if [[ "$lock_held" == 1 ]]; then
	warn "Database lock $LOCK_PATH is still held by live process $lock_pid. Migrations will not overwrite a database that process has open."
	false
fi

info "Backing up database and attachments to $BACKUP_DIR"
if [[ -f "$DB_PATH" ]]; then
	cp -a "$DB_PATH" "$BACKUP_DIR/accounting.db"
else
	warn "No database at $DB_PATH yet"
fi
if [[ -d "$ATT_PATH" ]]; then
	cp -a "$ATT_PATH" "$BACKUP_DIR/attachments"
fi

info "Applying database migrations"
NODE_ENV=production npx tsx scripts/apply-migrations.ts

info "Restarting only $BACKEND_NAME and $FRONTEND_NAME"
if ! command -v pm2 >/dev/null 2>&1; then
	die "pm2 is not installed"
fi
restart_accounting

info "Waiting for the API"
PORT="${BACKEND_PORT:-3000}"
ok=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
	if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null; then
		ok=1
		break
	fi
	sleep 1
done
if [[ "$ok" != 1 ]]; then
	die "Health check failed on http://127.0.0.1:${PORT}/api/health"
fi

trap - ERR
info "Update complete at $(git rev-parse --short HEAD)."
info "Backup: $BACKUP_DIR"
info "Full log: $LOG_FILE"
