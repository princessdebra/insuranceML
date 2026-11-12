#!/usr/bin/env bash
# Restore a backup made by backup.sh. See RESTORE.md.
#
#   deploy/restore.sh BACKUP.db.gz [TARGET_DB]            # TARGET_DB defaults to ./claims_database.db
#   FORCE=1 deploy/restore.sh BACKUP.db.gz TARGET_DB      # allow replacing an existing database
#
# STOP THE API FIRST (e.g. `sudo systemctl stop oldmutual-api`). Replacing a database file under a running
# app corrupts it. The existing target is never deleted: it is moved aside as TARGET.pre-restore.<timestamp>.
set -euo pipefail
umask 077

BACKUP="${1:-}"; TARGET="${2:-./claims_database.db}"
log() { printf '%s restore: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

[[ -n "$BACKUP" && -f "$BACKUP" ]] || die "usage: restore.sh BACKUP.db.gz [TARGET_DB]"
PY=""
for c in python3 python; do command -v "$c" >/dev/null 2>&1 && "$c" -c "import sqlite3" >/dev/null 2>&1 && { PY="$c"; break; }; done

if [[ -f "$BACKUP.sha256" ]]; then
  ( cd "$(dirname "$BACKUP")" && sha256sum -c "$(basename "$BACKUP").sha256" >/dev/null ) || die "checksum mismatch: the backup file is damaged"
  log "checksum verified"
else
  log "WARNING: no .sha256 file next to the backup, skipping checksum"
fi

TMP="$(mktemp "${TARGET}.restore.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
gzip -dc "$BACKUP" > "$TMP"

if command -v sqlite3 >/dev/null 2>&1; then RESULT="$(sqlite3 "$TMP" 'PRAGMA integrity_check;')"
else RESULT="$("$PY" - "$TMP" <<'PYEOF'
import sqlite3, sys
print(sqlite3.connect(sys.argv[1]).execute("PRAGMA integrity_check").fetchone()[0])
PYEOF
)"; fi
[[ "$RESULT" == "ok" ]] || die "integrity_check on the backup said: $RESULT"
log "backup passes integrity_check"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
if [[ -e "$TARGET" ]]; then
  [[ "${FORCE:-0}" == "1" ]] || die "$TARGET exists. Re-run with FORCE=1 to replace it (the old file is kept as $TARGET.pre-restore.$TS)"
  mv "$TARGET" "$TARGET.pre-restore.$TS"
  log "moved existing database to $TARGET.pre-restore.$TS"
fi
# A leftover -wal/-shm from the old database would be replayed onto the restored one and corrupt it.
for sfx in -wal -shm; do
  [[ -e "$TARGET$sfx" ]] && mv "$TARGET$sfx" "$TARGET$sfx.pre-restore.$TS" && log "moved stale $TARGET$sfx aside"
done
mv "$TMP" "$TARGET"; trap - EXIT
chmod 600 "$TARGET"
log "restored $TARGET from $BACKUP. Start the API again and check /health."
