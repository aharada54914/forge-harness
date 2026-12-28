# Python

## Detect
Read pyproject.toml, tox.ini, requirements and the CI interpreter matrix.

## Static checks
Use the project environment for ruff check and mypy or pyright with the configured package roots.

## Exercise
Run python -m pytest -ra or unittest discovery. Count xfails and skips. Exercise the installed import outside the source tree and synchronize async writers at a barrier.

## Failure example
A broad except swallows a malformed payload. Assert the exact exception and unchanged state.

## Boundary
Collection imports conftest and plugins. Avoid live service fixtures and implicit environment sync.

## Coverage
Follow [verification](verification.md). Inventory FastAPI `app.routes`, the Django URL table, and CLI subcommands.
Smoke CLI `--help` plus one representative invocation, then each API route.
Use Hypothesis, stateful tests and Atheris from [recipes](python/recipes.md) only when already installed; otherwise report the missing tool.

## Further recipes
- [recipes](python/recipes.md)
- [tools](python/tools.md)
- [types](python/types.md)
