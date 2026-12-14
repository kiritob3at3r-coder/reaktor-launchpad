# Set up Reaktor Launchpad locally

The Hardhat project is in [reaktor-master](../reaktor-master/), and its [integration test notes](../reaktor-master/test/integration/README.md) describe additional scenarios.

## Prerequisites
- Node.js and npm compatible with the Hardhat version in the lockfile.
- Optional: Docker with Compose. A live RPC or production wallet is not needed for a local compile.

## Compile and test
From the repository root:
```sh
cd reaktor-master
npm ci
npm run build
```
For local tests, leave fork and deployment options unset, check `hardhat.config.ts`, and run:
```sh
npm test
```
Use an isolated Hardhat network. The optional fork tests need your own RPC and are a separate step, not the default setup.

## Deployment and configuration
Start from `.env.example` only if you need custom test-network settings. Never commit the filled file. The Compose file includes development, fork, and operational services; run `docker compose config --services` from `reaktor-master` to inspect them, not every service at once. Do not run deploy, sweep, or fund-handling scripts as a smoke test. Existing OpenZeppelin manifests and deployment records were omitted from the source snapshot; a new local deployment creates its own state.

This snapshot excludes internal security-audit probes and their auxiliary contracts.
