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

## Further recipes
- [recipes](python/recipes.md)
- [tools](python/tools.md)
- [types](python/types.md)
