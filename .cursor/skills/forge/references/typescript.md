# JavaScript and TypeScript

## Detect
Identify package.json workspaces, lockfile, tsconfig and ESM/CJS exports.

## Static checks
Run the local tsc --noEmit for the relevant project and configured type-aware lint.

## Exercise
Run the package test script in single-run mode. Exercise the built export as a consumer and await persistence before reading back.

## Failure example
A type assertion accepts malformed JSON. Pass invalid input and require rejection before the write.

## Boundary
Inspect lifecycle scripts and avoid implicit npx downloads. Check unhandled rejections and focused tests.

## Coverage
Follow [verification](verification.md). Inventory the framework route table, OpenAPI spec, and `package.json` `exports` and `bin` with `node -p "require('./package.json').exports"`.
Import public exports as a consumer and smoke each HTTP route.
Use `fast-check` and `Jazzer.js` from [recipes](typescript/recipes.md) only when already installed; otherwise report the missing tool.

## Further recipes
- [recipes](typescript/recipes.md)
- [supply-chain](typescript/supply-chain.md)
- [tools](typescript/tools.md)
