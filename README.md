<p align="center">
  <img src="docs/reference/logo.svg" alt="yoryon-harness" width="112">
</p>

<h1 align="center">yoryon-harness</h1>

<p align="center"><strong>Zero-dependency Universal Agent Harness CLI for deterministic repo checks, hooks, watchdogs, and sandboxed runs.</strong></p>

## Quick start

```bash
# Link CLI globally from this repository
npm link

# Initialize skeleton, hooks, and run deterministic checks
harness init
harness doctor

# Run commands under watchdog, isolated sandbox, or clean stale sandboxes/worktrees
harness watch --timeout 30s -- npm test
harness run verify -- npm test
harness clean --worktrees
```

## Learn more

- [AGENTS.md](AGENTS.md) · [docs/README.md](docs/README.md) · [docs/reference/INDEX.md](docs/reference/INDEX.md)
