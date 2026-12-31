.PHONY: up down test test-int typecheck dev scan hooks logs

up:
	docker compose up -d --build --wait

down:
	docker compose down -v

test:
	@# Host port 5432 stays free. Checks the resolved config, so .env counts too.
	@ports=$$(docker compose config) && ! echo "$$ports" | grep -q 'published: "5432"' || { echo 'host port 5432 is mapped in compose' >&2; exit 1; }
	cd server && npm test

# Integration tests start their own Postgres 18 with testcontainers.
test-int:
	cd server && npm run test:int

typecheck:
	cd server && npm run typecheck

logs:
	docker compose logs -f app

# Runs on the host against the compose shards on 9011-9015.
dev:
	docker compose up -d --wait shard-1 shard-2 shard-3 shard-4 shard-5
	docker compose stop app
	[ -f .env ] || cp .env.example .env
	set -a && . ./.env && set +a && cd server && npm run dev

scan:
	gitleaks detect --no-banner --redact

hooks:
	git config core.hooksPath .githooks
