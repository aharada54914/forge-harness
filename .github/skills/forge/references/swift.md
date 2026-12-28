# Swift

## Detect
Read Package.swift, .xcodeproj or workspace schemes and deployment targets.

## Static checks
Check the local swift build or configured compiler diagnostics for the target.

## Exercise
Run swift test or xcodebuild test on an available test simulator. Check XCTest counts and exercise asynchronous completion and cancellation.

## Failure example
A callback completes twice. Assert one fulfillment and observe late callbacks.

## Boundary
Inspect package plugins. Do not change signing, provision devices or publish builds.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory screens, navigation destinations and the public API.
Smoke each screen with `XCUITest` when a simulator is available; otherwise run `swift test`.
Run `SwiftCheck` only when it is already installed; otherwise report the gap. Never install it.
