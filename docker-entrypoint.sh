#!/bin/sh
set -e

run_sync_server() {
	DB_DIR=$(dirname "${DB_PATH:-/data/pwa.db}")
	READ_DIRS="/app,/data,/deno-dir,${DB_DIR}"
	WRITE_DIRS="/data,${DB_DIR}"
	if [ -n "${SOCKET:-}" ]; then
		SOCK_DIR=$(dirname "${SOCKET}")
		READ_DIRS="${READ_DIRS},${SOCK_DIR}"
		WRITE_DIRS="${WRITE_DIRS},${SOCK_DIR}"
	fi
	if [ -n "${BASE_TEMPLATE_PATH:-}" ]; then
		TPL_DIR=$(dirname "${BASE_TEMPLATE_PATH}")
		READ_DIRS="${READ_DIRS},${TPL_DIR}"
	fi
	exec deno run --unstable-worker-options --allow-net --allow-env --allow-read="${READ_DIRS}" --allow-write="${WRITE_DIRS}" server/run.ts "$@"
}

run_ops_cli() {
	DB_DIR=$(dirname "${DB_PATH:-/data/pwa.db}")
	READ_DIRS="/app,/data,/deno-dir,${DB_DIR}"
	WRITE_DIRS="/data,${DB_DIR}"
	NEXT_IS_PATH=""
	NEEDS_VACUUM=""
	for arg in "$@"; do
		if [ -n "$NEXT_IS_PATH" ]; then
			ARG_DIR=$(dirname "$arg")
			READ_DIRS="${READ_DIRS},${ARG_DIR}"
			WRITE_DIRS="${WRITE_DIRS},${ARG_DIR}"
			NEXT_IS_PATH=""
			continue
		fi
		case "$arg" in
			--vacuum)
				NEEDS_VACUUM="1"
				;;
			--db | --out | --from | --to)
				NEXT_IS_PATH="1"
				;;
			--db=* | --out=* | --from=* | --to=*)
				ARG_VAL="${arg#*=}"
				ARG_DIR=$(dirname "$ARG_VAL")
				READ_DIRS="${READ_DIRS},${ARG_DIR}"
				WRITE_DIRS="${WRITE_DIRS},${ARG_DIR}"
				;;
		esac
	done
	# SQLite VACUUM requires SQLITE_LIMIT_ATTACHED > 0, which Deno 2.9+ node:sqlite only allows with --allow-all
	if [ -n "$NEEDS_VACUUM" ]; then
		exec deno run --allow-all server/run.ts "$@"
	fi
	exec deno run --allow-env --allow-read="${READ_DIRS}" --allow-write="${WRITE_DIRS}" server/run.ts "$@"
}

# If no arguments or first argument is 'server/run.ts'
if [ "$#" -eq 0 ] || [ "$1" = "server/run.ts" ]; then
	shift 1 2>/dev/null || true
	run_sync_server "$@"
fi

# If first argument starts with a hyphen (flags to server/run.ts, e.g. --port 8000)
if [ "${1#-}" != "$1" ]; then
	run_sync_server "$@"
fi

# Utility helper to generate admin password hash & salt
if [ "$1" = "hash" ] || [ "$1" = "hash-admin-password" ]; then
	shift
	exec deno run --allow-env server/hash-admin-password.ts "$@"
fi

# Operational SQLite CLI subcommands (backup, verify, gc, restore)
case "$1" in
	backup | verify | gc | restore)
		run_ops_cli "$@"
		;;
esac

# If first arg is a known Deno subcommand, delegate to deno
case "$1" in
	add | bench | bundle | cache | compile | completions | coverage | doc | eval | fmt | help | init | info | install | jupyter | lint | lsp | publish | remove | repl | run | serve | task | test | types | uninstall | upgrade | vendor )
		exec deno "$@"
		;;
esac

# Otherwise, execute command as given (e.g., sh, bash)
exec "$@"
