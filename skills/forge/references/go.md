# Go

## Detect
Enumerate go.work modules, go.mod versions, tags and cgo requirements.

## Static checks
Run go vet ./... in each affected module.

## Exercise
Run go test -count=1 ./... per module and go test -race with supported tags. Coordinate concurrent updates and replay saved fuzz inputs.

## Failure example
A removed mutex causes DATA RACE under overlapping writes. Assert final counts too.

## Boundary
Avoid fetching modules without permission. Report missing toolchains and excluded build tags.

## Further recipes
- [recipes](go/recipes.md)
- [tools](go/tools.md)
