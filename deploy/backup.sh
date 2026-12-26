#!/usr/bin/env bash
# Backs up the database and the uploaded photos to /srv/avel/backups (every night: avel-backup.timer; and before each
# deploy). Keeps two weeks. Copy the folder to another machine too: a backup on the same disk dies with it.
#
# Restore:  pg_restore --clean --if-exists --no-owner -d "postgresql://…" db-….dump
#           tar -xzf uploads-….tar.gz -C /srv/avel/shared
set -euo pipefail
umask 077

APP_DIR="${APP_DIR:-/srv/avel}"
KEEP_DAYS=14
OUT="$APP_DIR/backups"
STAMP="$(date +%Y%m%d-%H%M%S)"

# DATABASE_URL from .env, without quotes and without Prisma's «?schema=…» (pg_dump refuses it)
url="$(sed -n 's/^DATABASE_URL=//p' "$APP_DIR/shared/.env" | tail -n 1 | tr -d "\"'\r")"
url="${url%%\?*}"
[ -n "$url" ] || {
	echo 'DATABASE_URL در .env نیست.' >&2
	exit 1
}

mkdir -p "$OUT"
# written under another name first, so a backup cut off halfway never looks like a good one
pg_dump --format=custom --file="$OUT/.db.part" "$url"
mv "$OUT/.db.part" "$OUT/db-$STAMP.dump"
tar -czf "$OUT/.uploads.part" -C "$APP_DIR/shared" uploads
mv "$OUT/.uploads.part" "$OUT/uploads-$STAMP.tar.gz"

find "$OUT" -maxdepth 1 -type f \( -name 'db-*.dump' -o -name 'uploads-*.tar.gz' \) -mtime "+$KEEP_DAYS" -delete
echo "بکاپ: $OUT/db-$STAMP.dump"
