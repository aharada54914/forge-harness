# Java and Kotlin

## Detect
Read pom.xml or build.gradle.kts, wrapper version, JDK and source sets.

## Static checks
Use existing offline Maven compile or Gradle classes plus configured detekt.

## Exercise
Run mvn -o verify or gradle --offline check with the pinned local toolchain. Inspect Surefire, Failsafe or Gradle XML counts. Exercise nullable Java calls from Kotlin.

## Failure example
Missing JUnit engine yields zero tests. Confirm the named class ran and its null case failed before repair.

## Boundary
Check build plugins and integration profiles before running. Avoid wrapper downloads or shared databases.

## Coverage
Follow [verification](verification.md). Inventory Spring request mappings, OpenAPI, and Gradle or Maven modules.
List modules with `mvn -o -q help:evaluate` or `gradle --offline projects`, then smoke each endpoint with `MockMvc` or a booted local server.
Use `jqwik` only when it is already installed; otherwise report the missing tool.
