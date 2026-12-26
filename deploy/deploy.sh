#!/usr/bin/env bash
# Publishes the newest commit of the main branch on the server. Run it as the site's user:
#
#   bash /srv/avel/repo/deploy/deploy.sh              the newest commit
#   bash /srv/avel/repo/deploy/deploy.sh --rollback   back to the release before this one
#
# Every release is built in its own folder while the old one keeps serving; the site only moves over when the build
# worked, and moves back by itself when the new release does not answer. The guide: deploy/DEPLOY.md
#
#   /srv/avel/repo       the git clone (this script lives in it)
#   /srv/avel/shared     what every release shares: .env and uploads/
#   /srv/avel/releases   the last few releases; /srv/avel/current points at the live one
#   /srv/avel/backups    database and photos (deploy/backup.sh)
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/avel}"
BRANCH="${BRANCH:-main}"
SERVICE="${SERVICE:-avel}"
KEEP_RELEASES=3

say() { printf '\n== %s\n' "$*"; }
fail() {
	printf '\nخطا: %s\n' "$*" >&2
	exit 1
}

restart() { sudo systemctl restart "$SERVICE"; }

# Points «current» at a release in one step (no moment without a site).
switch_to() {
	ln -sfn "$1" "$APP_DIR/current.next"
	mv -Tf "$APP_DIR/current.next" "$APP_DIR/current"
}

healthy() {
	local port
	port="$(sed -n 's/^PORT=["'\'']\{0,1\}\([0-9]*\).*/\1/p' "$APP_DIR/shared/.env" | tail -n 1)"
	for _ in $(seq 1 30); do
		curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${port:-3000}/health" 2>/dev/null && return 0
		sleep 1
	done
	return 1
}

rollback() {
	local live previous
	live="$(readlink -f "$APP_DIR/current")"
	previous="$(find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d | sort | awk -v live="$live" '$0 < live' | tail -n 1)"
	[ -n "$previous" ] || fail 'نسخه‌ی قبلی‌ای نمانده.'
	say "برگشت به $(basename "$previous")"
	switch_to "$previous"
	restart
	healthy || fail "جواب نمی‌دهد؛ لاگ: journalctl -u $SERVICE -n 50"
	say 'انجام شد. (تغییرهای دیتابیس برنمی‌گردند.)'
}

main() {
	exec 9>"$APP_DIR/.deploy.lock"
	flock -n 9 || fail 'یک دیپلوی دیگر در حال اجراست.'

	if [ "${1:-}" = '--rollback' ]; then
		rollback
		return
	fi
	[ -z "${1:-}" ] || fail "گزینه‌ی ناشناس: $1"
	[ -f "$APP_DIR/shared/.env" ] || fail "$APP_DIR/shared/.env نیست."

	say 'گرفتن آخرین کد'
	git -C "$APP_DIR/repo" fetch --prune origin "$BRANCH"
	git -C "$APP_DIR/repo" reset --hard "origin/$BRANCH"
	# not «local»: the cleanup below runs after this function has ended
	release=''
	local previous=''
	release="$APP_DIR/releases/$(date +%Y%m%d-%H%M%S)-$(git -C "$APP_DIR/repo" rev-parse --short HEAD)"
	[ -L "$APP_DIR/current" ] && previous="$(readlink -f "$APP_DIR/current")"

	mkdir -p "$release" "$APP_DIR/shared/uploads/products"
	# a release that did not get published is removed again
	trap 'rm -rf "$release"' EXIT
	git -C "$APP_DIR/repo" archive HEAD | tar -x -C "$release"
	rm -rf "$release/uploads"
	ln -s "$APP_DIR/shared/uploads" "$release/uploads"
	ln -s "$APP_DIR/shared/.env" "$release/.env"

	say 'نصب پکیج‌ها و build'
	cd "$release"
	npm ci --no-audit --no-fund
	npm run build

	if [ -n "$previous" ]; then
		say 'بکاپ قبل از تغییر دیتابیس'
		APP_DIR="$APP_DIR" bash "$release/deploy/backup.sh"
	fi
	say 'تغییرهای دیتابیس'
	npx prisma migrate deploy

	say 'روشن کردن نسخه‌ی تازه'
	switch_to "$release"
	trap - EXIT
	if ! { restart && healthy; }; then
		if [ -n "$previous" ]; then
			switch_to "$previous"
			restart || true
			# gone, so a later --rollback never lands on it
			rm -rf "$release"
			healthy && printf 'سایت روی نسخه‌ی قبلی برگشت.\n' >&2
		fi
		fail "نسخه‌ی تازه جواب نداد؛ لاگ: journalctl -u $SERVICE -n 50"
	fi

	# the oldest releases go; the live one is never among them
	find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d | sort | head -n "-$KEEP_RELEASES" | grep -vxF "$release" | xargs -r -d '\n' rm -rf || true
	say "منتشر شد: $(basename "$release")"
}

# in a function, so the update of this very file by git (above) does not change a script that is half read
main "$@"
exit
