# C and C++

## Detect
Find CMakeLists.txt, CMakePresets.json, compile_commands.json or Makefile.

## Static checks
Check compiler flags and run configured clang-tidy on changed translation units.

## Exercise
Build out of tree with cmake --build on the configured build directory. Run ctest --output-on-failure --no-tests=error there and exercise the binary with boundary sizes under supported ASan and UBSan builds.

## Failure example
One extra byte at the end of a buffer triggers an AddressSanitizer report even with correct stdout.

## Boundary
Inspect custom targets and FetchContent. Avoid installation or privileged device access.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory CLI options from `--help` and public headers.
Run the binary on boundary-sized inputs with ASan and UBSan.
Use `libFuzzer` only when existing fuzz configuration is present; otherwise report the gap. Never install it.
