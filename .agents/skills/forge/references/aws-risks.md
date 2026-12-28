# AWS verification pitfalls

Use only disposable examples under the permissions in the parent guidance. Check local tool versions first.

## By risk
| The change touches | Add | Counts as proof when |
|---|---|---|
| a construct id, a move between stacks, a refactoring | compare logical ids in the template before and after | no stateful resource has a new logical id |
| a stateful resource (database, bucket, table, volume) | assert `DeletionPolicy` and `UpdateReplacePolicy` with `hasResource` | the test fails when you remove `removalPolicy` |
| IAM | `allResourcesProperties`, or a loop over `findResources('AWS::IAM::Policy')` | a planted `Resource: '*'` fails it |
| network and encryption | the same, over every resource of the type | a planted open ingress rule fails it |
| context lookups (`fromLookup`) | use reviewed non-sensitive context fixtures; synth without credentials | synth makes no lookup and leaves the file unchanged |
| stages and conditions | instantiate the stack once per stage in the test | each stage has its own assertion |

## False passes in assertions
| Assertion | It passes because | Use instead |
|---|---|---|
| `hasResourceProperties(type, props)` | **one** matching resource is enough | `allResourcesProperties(type, props)`; it also fails when there are none |
| `Match.absent()` or `Match.not()` in it | one resource without the property is enough | the `allResources*` form |
| `resourceCountIs('AWS::S3::Buckett', 0)` | a misspelt type has zero resources | first assert a positive count for the type elsewhere |
| `findResources(type)` followed by a loop | an empty result runs no assertion | assert the number of keys first |
| a loose object match | extra properties are allowed by default | `Match.objectEquals` for policies and rules |
| a snapshot test | it was updated with `-u` in the same change | read the snapshot diff; keep a named assertion for each risk. AWS advises against snapshots as the regression test |
| a test on a hand-made stack | it does not build the stack that ships | import the real stack class with each stage's props |

## False passes in the tools
| Command | It passes because | Detect it |
|---|---|---|
| `cdk synth` | warnings do not fail it; the built-in validation plugin is off with `--validation false`, `CDK_VALIDATION` or `validateOnSynth`; `acknowledge` on a high scope hides a rule for everything below it | read the output; search for these in `cdk.json`, scripts, CI and the diff |
| `cdk diff` in CI | it exits 0 with differences unless `--fail` | read the text, not the code |
| `cdk diff --method auto` | it falls back to comparing templates only, without replacement details | `--method change-set` fails instead of falling back |
| cdk-nag v3 | the plugin is not registered, or `acknowledge` on a base rule id hides every finding of that rule | plant one violation; list new `acknowledge` calls in the diff; read `policy-validation-report.json` |
| cfn-lint | ignored rules in `.cfnlintrc` or in metadata; `--non-zero-exit-code none` | exit code is a bit set: 2 error, 4 warning, 8 informational |
| cfn-guard | a rule is `SKIP` when the template has no such resource | read the summary; `SKIP` is not a pass |

cdk-nag 3 registers with `Validations.of(app).addPlugins(new AwsSolutionsChecks(app))`. The v2 form with `Aspects` and `NagSuppressions` is
gone. Upgrading across that border is a proposal to the human, because old suppressions stop working.

## Reading a change set
A change set shows what CloudFormation intends. AWS states that it does not guarantee success.
- Creation checks property syntax, resource name conflicts and service quotas. Failures from run-time conditions, such as
  custom resource logic or limits inside a service, still appear only during execution.
- `Replacement: Conditional` means unknown. Treat it as True.
- A standard change set ignores drift. A drift-aware one compares template, last deployment and live state, but
  falls back for resource types that do not support drift detection, and compares write-only properties with their previous value.
- The AWS CLI leaves nested stacks out unless `--include-nested-stacks` is given. Without it you see only that the nested stack changes.
- The set belongs to the stack state at creation. After any other deployment it is out of date. Request a fresh authorized preview.

Stop and hand over to the human for a Remove, a replacement of a stateful resource, an IAM or security group widening, or an unknown.

## Mutants worth planting
- Change `removalPolicy: RemovalPolicy.RETAIN` to `DESTROY` on the changed data store. A test must fail.
- Add a second resource of the same type with the open setting, next to the good one. This kills every "at least one" assertion.
