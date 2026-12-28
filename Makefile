# Load environment-specific .env file for SAM deploys (e.g. infra/.env.staging).
ifdef ENV
-include infra/.env.$(ENV)
endif

# Python packages.
.PHONY: py-lint
py-lint:
	uv run ruff check .
	uv run ruff format --check .

.PHONY: py-format
py-format:
	uv run ruff check --fix .
	uv run ruff format .

.PHONY: py-typecheck
py-typecheck:
	uv run ty check

# `py-test-unit` runs in parallel with pytest-xdist (`-n auto`). The integration tests share one
# database and one `next build`, so `py-test-integration` runs them in one process, and the root
# conftest.py stops a run with `-n` that selects them. `py-test` runs the two one after the
# other. Run pytest without `-n` to run unit tests in one process (for `--pdb`, say). See
# docs/developer/testing.md.
.PHONY: py-test-unit
py-test-unit:
	uv run pytest -v -n auto -m "not integration"

.PHONY: py-test-integration
py-test-integration:
	uv run pytest -v -m integration

.PHONY: py-test
py-test:
	$(MAKE) py-test-unit
	$(MAKE) py-test-integration

# The end-to-end suite: the real watcher (a `data-hub-watcher watch` process) against the
# Next.js test server and Postgres. It lives in watcher/e2e, outside pytest's testpaths, so
# none of the targets above collect it. It builds the watcher wheel and installs it with
# `uv tool install --python 3.12`. Like py-test-integration it builds into web/.next, so stop
# `make dev` first. It is not part of PR CI. See docs/developer/testing.md.
#
# `faulthandler_timeout` makes pytest print the stack of every thread when one test takes longer
# than 5 minutes, so a hang in CI shows where it hangs. It doesn't stop the test.
#
# The ignored test needs the Windows service. Only to load it, a release of the watcher would
# depend on the `test-watchers` command.
.PHONY: py-test-e2e
py-test-e2e:
	uv run pytest watcher/e2e --ignore=watcher/e2e/test_test_watchers.py -m e2e -v -o faulthandler_timeout=300

# Used by the publish-watcher workflow to refuse releases where the git tag
# (e.g. `watcher-v0.3.0`) doesn't match `[project].version` in
# watcher/pyproject.toml. Reads the tag from the GITHUB_REF / TAG env var
# so it can be invoked from CI without parsing argv. Locally, run
# `TAG=watcher-v0.1.0 make py-check-watcher-version` to verify a tag.
.PHONY: py-check-watcher-version
py-check-watcher-version:
	@TAG="$${TAG:-$${GITHUB_REF##refs/tags/}}"; \
	VERSION=$$(uv run python -c 'import tomllib, pathlib; print(tomllib.loads(pathlib.Path("watcher/pyproject.toml").read_text())["project"]["version"])'); \
	EXPECTED="watcher-v$$VERSION"; \
	if [ "$$TAG" != "$$EXPECTED" ]; then \
		echo "Tag mismatch: git tag '$$TAG' does not match watcher/pyproject.toml version '$$VERSION' (expected tag '$$EXPECTED')."; \
		exit 1; \
	fi; \
	echo "OK: tag $$TAG matches watcher/pyproject.toml version $$VERSION"

# Regenerate the watcher CLI catalog the docs site renders its CLI reference
# from. The snapshot is committed; the Python test workflow fails when it is
# out of date. Run this after changing watcher/src/data_hub_watcher/cli.py or
# bumping the watcher version, then `make docs-bundle-generate`, because the
# MCP docs bundle embeds the CLI reference page.
.PHONY: py-watcher-cli-catalog
py-watcher-cli-catalog:
	uv run python -m data_hub_watcher.cli_catalog docs/site/src/lib/cli-catalog.snapshot.json

# Web app.
.PHONY: fe-format
fe-format:
	cd web && npm run lint:fix

.PHONY: fe-lint
fe-lint:
	cd web && npm run lint:check

.PHONY: fe-typecheck
fe-typecheck:
	cd web && npm run typecheck

.PHONY: fe-test-unit
fe-test-unit:
	cd web && npm run test:unit

.PHONY: fe-test-integration
fe-test-integration:
	cd web && npm run test:integration

.PHONY: fe-test
fe-test:
	cd web && npm run test:unit && npm run test:integration

.PHONY: dev
dev:
	cd web && npm run dev

# Reset the local Postgres database, re-push the Drizzle schema, and load
# a deterministic seed (Alice + teammates, prod instrument catalog, watchers,
# runs, files, comments, attributions, archive jobs). See
# docs/developer/local-development.md for the full local-only dev workflow.
.PHONY: db-reseed
db-reseed:
	cd web && npm run db:reseed

# Re-run the post-seed handler step that drives `data-hub-process handler`
# over each fixture-bearing run. Use this when `make db-reseed` ran before
# `make dev` was up — the seed itself prints this hint when it skips.
.PHONY: db-process-fixtures
db-process-fixtures:
	cd web && npm run db:process-fixtures

.PHONY: fe-build
fe-build:
	cd web && npm run build

.PHONY: openapi-generate
openapi-generate:
	cd web && npm run openapi:generate

.PHONY: mcp-catalog-generate
mcp-catalog-generate:
	cd web && npm run mcp-catalog:generate

# List the changes that would break an MCP client holding another branch's tool
# list, the same check the TypeScript lint workflow runs on pull requests. It
# regenerates the MCP catalog snapshot first, then compares it with BASE's copy.
# It reads BASE from your local refs and doesn't fetch, so BASE is only as
# current as your last fetch.
# Usage: make mcp-catalog-check-compat [BASE=origin/staging]
BASE ?= origin/staging

.PHONY: mcp-catalog-check-compat
mcp-catalog-check-compat: mcp-catalog-generate
	@base=$$(mktemp); \
	git show $(BASE):docs/site/src/lib/mcp-catalog.snapshot.json > "$$base" \
		&& (cd web && npm run mcp-catalog:check-compat -- "$$base" ../docs/site/src/lib/mcp-catalog.snapshot.json); \
	status=$$?; \
	rm -f "$$base"; \
	exit $$status

# Docs site (docs/site). The developer docs in docs/developer are plain
# Markdown and have no build step.
.PHONY: docs-dev
docs-dev:
	cd docs/site && npm run dev

# Bundle the docs pages into web/ so the MCP server can answer questions about
# Data Hub from the docs that ship with each deployment. Run after changing a
# docs page or the watcher CLI snapshot, which the bundle embeds. CI fails when
# the committed bundle is stale.
.PHONY: docs-bundle-generate
docs-bundle-generate:
	cd docs/site && npm run docs-bundle:generate

# Regenerate the three snapshots the docs site renders its API, MCP, and
# watcher CLI reference pages from, then the docs bundle for the MCP server,
# which embeds the CLI snapshot. Run after changing the REST API, the MCP
# tools, the watcher CLI, or a docs page. CI fails when a committed copy is
# stale.
.PHONY: docs-catalogs
docs-catalogs:
	make openapi-generate
	make mcp-catalog-generate
	make py-watcher-cli-catalog
	make docs-bundle-generate

# Retake the docs site screenshots from a throwaway local database and rewrite
# docs/site/public/images. Needs Postgres, uv, and Playwright's Chromium.
# Usage: make docs-screenshots [ONLY=home,my-runs] [SKIP_SEED=1]. See
# docs/developer/local-development.md.
.PHONY: docs-screenshots
docs-screenshots:
	cd web && npm run docs:screenshots -- $(if $(ONLY),--only $(ONLY)) $(if $(SKIP_SEED),--skip-seed)

.PHONY: docs-format
docs-format:
	cd docs/site && npm run lint:fix

.PHONY: docs-lint
docs-lint:
	cd docs/site && npm run lint:check

.PHONY: docs-typecheck
docs-typecheck:
	cd docs/site && npm run typecheck

.PHONY: docs-links
docs-links:
	cd docs/site && npm run check:links

.PHONY: docs-build
docs-build:
	cd docs/site && npm run build

# Formatting, linting, and type checking.
.PHONY: py-check
py-check:
	make py-format
	make py-lint
	make py-typecheck

.PHONY: fe-check
fe-check:
	make fe-format
	make fe-lint
	make fe-typecheck

.PHONY: docs-check
docs-check:
	make docs-format
	make docs-lint
	make docs-typecheck
	make docs-links

.PHONY: check
check:
	make py-check
	make fe-check
	make docs-check

.PHONY: test
test:
	make py-test
	make fe-test

# Lambda.
.PHONY: docker-build-lambda
docker-build-lambda:
	docker build --provenance=false --platform linux/amd64 -f lambda/Dockerfile -t data-hub-lambda .

# Usage: make docker-push-lambda ENV=staging
.PHONY: docker-push-lambda
docker-push-lambda:
ifndef ENV
	$(error ENV is required, e.g. make docker-push-lambda ENV=staging)
endif
	$(eval AWS_ACCOUNT_ID := $(shell aws sts get-caller-identity --query Account --output text))
	$(eval ECR_REGISTRY := $(AWS_ACCOUNT_ID).dkr.ecr.us-west-1.amazonaws.com)
	$(eval IMAGE_TAG := $(ENV)-$(shell git rev-parse --short HEAD))
	aws ecr get-login-password --region us-west-1 \
		| docker login --username AWS --password-stdin $(ECR_REGISTRY)
	docker tag data-hub-lambda:latest $(ECR_REGISTRY)/data-hub-$(ENV):$(IMAGE_TAG)
	docker push $(ECR_REGISTRY)/data-hub-$(ENV):$(IMAGE_TAG)
	@echo "Pushed $(ECR_REGISTRY)/data-hub-$(ENV):$(IMAGE_TAG)"

# SAM infrastructure.
# Lint the CloudFormation templates with cfn-lint (via `sam validate --lint`).
# Offline and credential-free, so it's safe to run anywhere; kept out of
# `check` because it needs the SAM CLI, which only deployers install.
.PHONY: sam-validate
sam-validate:
	cd infra && sam validate --lint --region us-west-1 --template template.yaml
	cd infra && sam validate --lint --region us-west-1 --template bootstrap.yaml
	cd infra && sam validate --lint --region us-west-1 --template test-watchers.yaml

# Runs the CI and Makefile `sam deploy` commands with dummy credentials and no
# reachable AWS endpoint, to catch parameter overrides SAM rejects before AWS.
.PHONY: sam-check-overrides
sam-check-overrides:
	uv run --no-project --with pyyaml python .github/scripts/check_sam_deploy_overrides.py

.PHONY: sam-bootstrap
sam-bootstrap:
	aws cloudformation deploy \
		--template-file infra/bootstrap.yaml \
		--stack-name data-hub-bootstrap \
		--region us-west-1 \
		--capabilities CAPABILITY_NAMED_IAM \
		--tags project=arcadia-data-hub

# Usage: make sam-deploy ENV=staging
# AlarmEmail is quoted because SAM CLI rejects an empty `Key=` override.
.PHONY: sam-deploy
sam-deploy:
ifndef ENV
	$(error ENV is required, e.g. make sam-deploy ENV=staging)
endif
	cd infra && sam deploy --config-env $(ENV) \
		--resolve-s3 \
		--resolve-image-repos \
		--parameter-overrides \
		"Environment=$(ENV)" \
		"EcrImageUri=$(ECR_IMAGE_URI)" \
		"DataHubApiUrl=$(DATA_HUB_API_URL)" \
		"DataHubApiKey=$(DATA_HUB_API_KEY)" \
		"GitHubOidcProviderArn=$(GITHUB_OIDC_PROVIDER_ARN)" \
		"VercelOidcProviderArn=$(VERCEL_OIDC_PROVIDER_ARN)" \
		"AdminDeployPrincipalArn=$(ADMIN_DEPLOY_PRINCIPAL_ARN)" \
		"EnableS3Files=$(ENABLE_S3_FILES)" \
		'AlarmEmail="$(ALARM_EMAIL)"'

# Usage: make sam-status ENV=staging
.PHONY: sam-status
sam-status:
ifndef ENV
	$(error ENV is required, e.g. make sam-status ENV=staging)
endif
	aws cloudformation describe-stacks --stack-name data-hub-$(ENV) \
		--region us-west-1 --query 'Stacks[0].StackStatus' --output text

# Usage: make sam-teardown ENV=staging
.PHONY: sam-teardown
sam-teardown:
ifndef ENV
	$(error ENV is required, e.g. make sam-teardown ENV=staging)
endif
ifeq ($(ENV),production)
	$(error Refusing to tear down production — do this manually)
endif
	@echo "Tearing down data-hub-$(ENV)..."
	aws cloudformation delete-stack --stack-name data-hub-$(ENV) --region us-west-1
	aws cloudformation wait stack-delete-complete --stack-name data-hub-$(ENV) --region us-west-1
	@echo "Removing retained S3 buckets..."
	-aws s3 rb s3://arcadia-data-hub-raw-$(ENV) --force
	-aws s3 rb s3://arcadia-data-hub-processed-$(ENV) --force
	-aws s3 rb s3://arcadia-data-hub-archives-$(ENV) --force
	@echo "Teardown complete."

# The two machines that run test watchers against staging. Staging only, and for an admin.
# It turns new machines on, and replaces the old ones when AWS has a newer image.
# See docs/developer/test-watchers-on-aws.md.
.PHONY: test-watchers-deploy
test-watchers-deploy:
	aws cloudformation deploy \
		--template-file infra/test-watchers.yaml \
		--stack-name data-hub-test-watchers \
		--region us-west-1 \
		--capabilities CAPABILITY_IAM \
		--no-fail-on-empty-changeset \
		--tags project=arcadia-data-hub purpose=test-watchers

.PHONY: test-watchers-teardown
test-watchers-teardown:
	aws cloudformation delete-stack --stack-name data-hub-test-watchers --region us-west-1
	aws cloudformation wait stack-delete-complete --stack-name data-hub-test-watchers --region us-west-1
