# =============================================================================
# Reaktor — the commands that matter (brief §5.5).
# Nobody should need to remember compose incantations.
# =============================================================================

COMPOSE ?= podman compose
NODE_BIN := $(HOME)/.local/opt/node/bin
export PATH := $(NODE_BIN):$(PATH)

.DEFAULT_GOAL := help
.PHONY: help dev test fork-test deploy build image rpc-check sweep wallet gas clean no-verify-check

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
	  | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

# ----------------------------------------------------------------- host-local
build: ## Compile contracts (host toolchain)
	npx hardhat compile

test: lint-tx ## Unit + invariant suite, fully local and in-process (CO7 §8)
	npx hardhat test

lint-tx: ## Fail the build if a transaction bypasses scripts/lib/tx.ts (CO7 ruling 1)
	npx ts-node --compiler-options '{"module":"commonjs","target":"es2022","esModuleInterop":true,"skipLibCheck":true}' scripts/lint-tx-paths.ts

itest: ## Integration suite against a fork of mainnet (CO8 §6)
	@test -n "$$RPC_URL" || { echo "RPC_URL is unset — see .env.example"; exit 1; }
	npx hardhat test test/integration/**/*.test.ts


gas: ## Run the suite with a gas report
	REPORT_GAS=true npx hardhat test

wallet: ## Generate the platform fee-recipient wallet into .env
	npx hardhat run scripts/00-generate-platform-wallet.ts

rpc-check: ## Prove the RPC is reachable and v4 is deployed on 4663
	npx hardhat run scripts/05-rpc-smoke.ts

clean: ## Remove build output
	rm -rf artifacts cache typechain-types

# ----------------------------------------------------------------- containers
image: ## Build the container image
	$(COMPOSE) build dev

dev: image ## Interactive shell inside the toolchain container
	$(COMPOSE) run --rm --entrypoint /bin/bash dev

fork-test: image ## Run the suite against a fork of chain 4663
	FORK=true $(COMPOSE) run --rm dev npx hardhat test

no-verify-check: ## Fail if any source-verification path is back in the repo (step 1e)
	npx ts-node --compiler-options '{"module":"commonjs","target":"es2022","esModuleInterop":true,"skipLibCheck":true}' tools/no-verify-check.ts

preflight: no-verify-check ## Check everything needed to deploy on 4663 (read-only)
	npx hardhat run scripts/09-preflight.ts

fork-campaign: ## Run the whole suite against a TRUE fork of chain 4663
	@BLK=$$(curl -s -m 25 -X POST -H 'Content-Type: application/json' \
	  --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' \
	  "$$(grep '^RPC_URL=' .env | cut -d= -f2-)" | grep -o '0x[0-9a-f]*'); \
	PIN=$$(( $$BLK - 50 )); \
	echo "forking chain 4663 at block $$PIN"; \
	FORK=true FORK_BLOCK=$$PIN npx hardhat test

deploy: image ## Deploy the core to Robinhood Chain (DEPLOY_ENV=dryrun|mainnet required)
	@test -n "$$DEPLOY_ENV" || { echo "DEPLOY_ENV is unset — use dryrun or mainnet (CO8 §4.1)"; exit 1; }
	$(COMPOSE) run --rm -e DEPLOY_ENV dev npx hardhat run scripts/deploy-mainnet.ts --network robinhood

sweep: image ## Run one sweep pass
	$(COMPOSE) run --rm dev npx hardhat run scripts/04-sweep.ts --network robinhood
