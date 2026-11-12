#!/usr/bin/env bash
# Consistent, compressed, verified backup of the claims SQLite database.
#
#   deploy/backup.sh                      # uses the defaults below
#   DB_PATH=/srv/app/claims_database.db BACKUP_DIR=/var/backups/claims RETENTION_DAYS=14 deploy/backup.sh
#
# Why not `cp`: the database runs in WAL mode, so a plain file copy can miss committed data that is still in
# the -wal file or capture a torn state. `.backup` (SQLite's online backup API) takes a transactionally
# consistent snapshot while the app keeps running.
#
# Env:
#   DB_PATH          database to back up              (default ./claims_database.db)
#   BACKUP_DIR       where backups go                 (default ./backups)
#   RETENTION_DAYS   delete backups older than this   (default 14)
#   OFFSITE_HOOK     optional executable, called as:  $OFFSITE_HOOK /path/to/claims_<ts>.db.gz
#                    (e.g. a script wrapping `aws s3 cp`, `rclone copy` or `scp`). If it fails the backup is
#                    reported as FAILED (exit 3) so cron/monitoring notices, but the local copy is kept.
#
# The backup contains PII (members, claims, ID photos): it is created mode 600. Encrypt it in your offsite hook.
set -euo pipefail
umask 077

DB_PATH="${DB_PATH:-./claims_database.db}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
OFFSITE_HOOK="${OFFSITE_HOOK:-}"

log() { printf '%s backup: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERROR: $*" >&2; exit "${2:-1}"; }

[[ -f "$DB_PATH" ]] || die "database not found: $DB_PATH"
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || die "RETENTION_DAYS must be a whole number"
mkdir -p "$BACKUP_DIR"

# Don't let two runs overlap (cron + manual). flock is on any Linux; skipped if unavailable.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$BACKUP_DIR/.backup.lock"
  flock -n 9 || die "another backup is already running" 2
fi

PY=""
for c in python3 python; do command -v "$c" >/dev/null 2>&1 && "$c" -c "import sqlite3" >/dev/null 2>&1 && { PY="$c"; break; }; done

sqlite_backup() {   # $1 = source db, $2 = destination file
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$1" ".timeout 30000" ".backup '$2'"
  elif [[ -n "$PY" ]]; then
    "$PY" - "$1" "$2" <<'PYEOF'
import sqlite3, sys
src = sqlite3.connect(sys.argv[1], timeout=30)
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)          # same online-backup API the sqlite3 CLI's .backup uses
dst.close(); src.close()
PYEOF
  else
    die "need the sqlite3 CLI or python3 to take a consistent backup"
  fi
}

sqlite_check() {    # $1 = db; prints the integrity_check result
  if command -v sqlite3 >/dev/null 2>&1; then sqlite3 "$1" "PRAGMA integrity_check;"
  else "$PY" - "$1" <<'PYEOF'
import sqlite3, sys
print(sqlite3.connect(sys.argv[1]).execute("PRAGMA integrity_check").fetchone()[0])
PYEOF
  fi
}

TS="$(date -u +%Y%m%dT%H%M%SZ)"
RAW="$BACKUP_DIR/claims_${TS}.db"
GZ="$RAW.gz"
trap 'rm -f "$RAW"' EXIT          # never leave an uncompressed copy behind, even on failure

log "snapshotting $DB_PATH"
sqlite_backup "$DB_PATH" "$RAW"

RESULT="$(sqlite_check "$RAW")"
[[ "$RESULT" == "ok" ]] || die "integrity_check on the new backup said: $RESULT (backup discarded)"

gzip -9 -c "$RAW" > "$GZ"
( cd "$BACKUP_DIR" && sha256sum "$(basename "$GZ")" > "$(basename "$GZ").sha256" )
chmod 600 "$GZ" "$GZ.sha256"
log "wrote $GZ ($(du -h "$GZ" | cut -f1)), integrity ok, sha256 recorded"

# Retention: only touch files this script creates.
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'claims_*.db.gz' -o -name 'claims_*.db.gz.sha256' \) -mtime +"$RETENTION_DAYS" -print -delete \
  | sed 's/^/pruned: /' || true

if [[ -n "$OFFSITE_HOOK" ]]; then
  log "running offsite hook"
  "$OFFSITE_HOOK" "$GZ" || die "offsite hook failed (local backup kept at $GZ)" 3
  log "offsite copy done"
else
  log "no OFFSITE_HOOK set: this backup exists only on this machine"
fi
log "done"
