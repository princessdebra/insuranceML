# Backup and restore (claims database)

Scripts: `deploy/backup.sh`, `deploy/restore.sh`. Both were tested against a throwaway WAL-mode database
(including committed rows that existed only in the `-wal` file, damaged backups, and stale `-wal` files).
They have **not** been run against production.

## What is and isn't covered

| Covered by `backup.sh` | NOT covered (back up separately) |
|---|---|
| `claims_database.db`: claims, members, policies, photos and documents (stored as BLOBs), chats, reserving ledger, audit trail | `claim_videos/`, `output_videos/` (regenerable from the claim, so lower priority) |
| | `cv/models/**/best.pt` (see `cv/models/README.md`) |
| | `.env` / `/etc/oldmutual/api.env` (secrets: keep in your password manager or vault) |

A plain `cp` of the database file is **not** a valid backup: the DB runs in WAL mode and recent commits can live
only in `claims_database.db-wal`. Always use `backup.sh`.

## Take a backup

```bash
cd /path/to/motor_insurance-master
DB_PATH=./claims_database.db BACKUP_DIR=/var/backups/claims RETENTION_DAYS=14 deploy/backup.sh
```

Output: `claims_<UTC timestamp>.db.gz` plus a `.sha256`, mode 600. The script runs `PRAGMA integrity_check` on the
snapshot before keeping it, deletes files older than `RETENTION_DAYS`, and exits non-zero on any problem
(2 = another backup running, 3 = offsite copy failed but local copy kept, 1 = anything else).

### Nightly schedule (cron example, 02:15 server time)

```
15 2 * * *  cd /path/to/motor_insurance-master && DB_PATH=./claims_database.db BACKUP_DIR=/var/backups/claims OFFSITE_HOOK=/usr/local/bin/claims-offsite.sh deploy/backup.sh >> /var/log/claims-backup.log 2>&1
```

Alert on a non-zero exit or on "no new file in 26 hours" (e.g. a monitoring check on the newest file's age).

### Offsite copy

`OFFSITE_HOOK` is any executable that takes the backup path as `$1`. Examples (write one that fits your storage):

```bash
#!/bin/sh
# /usr/local/bin/claims-offsite.sh : encrypt, then upload
set -e
gpg --batch --yes --encrypt --recipient backups@example.com -o "$1.gpg" "$1"
rclone copyto "$1.gpg" remote:claims-backups/"$(basename "$1").gpg"
rm -f "$1.gpg"
```

The backup holds personal data (member details, ID documents, claim photos). Encrypt before it leaves the server
and restrict who can read the bucket. This matters for the Kenya Data Protection Act.

## Restore

1. **Stop the API**: `sudo systemctl stop oldmutual-api`. Never swap a database under a running app.
2. Pick the backup (the newest `claims_*.db.gz`, or an earlier one to roll back further).
3. ```bash
   FORCE=1 deploy/restore.sh /var/backups/claims/claims_20261112T021500Z.db.gz ./claims_database.db
   ```
   It verifies the checksum, decompresses to a temp file, runs `integrity_check`, moves the current database
   (and any stale `-wal`/`-shm`) aside as `*.pre-restore.<timestamp>`, then puts the restored file in place.
   Nothing is deleted. Remove the `*.pre-restore.*` files yourself once you're satisfied.
4. Start the API: `sudo systemctl start oldmutual-api`, then check `/health` and open a recent claim in the UI.

Anything written after the backup's timestamp is lost (your RPO is up to 24 h with a nightly schedule).
For a tighter RPO, run `backup.sh` more often (it's cheap) or move to PostgreSQL with WAL archiving (Phase 3).

## Test the restore regularly

A backup you've never restored is a hope, not a backup. Monthly: restore the newest backup to a scratch path
(`deploy/restore.sh <file> /tmp/restore-test.db`), open it, and count rows in `claims`.
