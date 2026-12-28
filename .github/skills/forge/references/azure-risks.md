# AZURE verification pitfalls

Use only disposable examples under the permissions in the parent guidance. Check local tool versions first.

## By risk
| The change touches | Add | Counts as proof when |
|---|---|---|
| names, `scope`, conditions, loops | a snapshot for each environment, and one parameter file for each branch of an `if` | the snapshot difference shows only the resources you meant |
| a rename of a symbolic name or `name:` | read the what-if for a Delete beside a Create | no stateful resource is deleted or recreated |
| network, firewall, public access, TLS | PSRule, or an assertion on the built JSON | the rule fails when you plant the open setting |
| role assignments, managed identity | list each `roleDefinitionId` and scope from the built JSON | each pair is explained in the pull request |
| secrets | `@secure()` on the parameter; search outputs and the built JSON | no secret value or `listKeys()` result is in `outputs` |
| an API version | check the property still exists in the type | build shows no BCP type warning for that resource |

## False passes
| Command | It passes because | Detect it |
|---|---|---|
| `bicep build`, `bicep lint` | warnings exit 0; unknown properties are often only warnings | read the output; count warnings before and after. Raising a rule to `error` in `bicepconfig.json` is a human decision |
| `bicep lint main.bicep` | only this file and what it references is read | `--pattern "./**/*.bicep"` (double quotes work in every shell), and compare the file count |
| `bicep snapshot` without a mode | the default mode **overwrites** the baseline, so the next comparison is green | always pass `--mode validate`; the baseline must not change in the diff unless you meant it |
| `bicep snapshot` | it covers only the parameters you gave, and cannot evaluate `reference()` or `listKeys()` | one snapshot per environment; read entries reported as unsupported |
| PSRule | Bicep files are not expanded by default, so no Azure resource is tested | set `AZURE_BICEP_FILE_EXPANSION: true`, then check that the output names your resource |
| PSRule 2.9 | no matching rule or no valid input is not an error by default | fail when the count of processed objects is 0 |
| what-if | an empty list of changes is not proof | see the next section |

## Reading what-if
A clean what-if is a prediction, not proof that the deployment is safe or will succeed.
- Limits: 500 nested templates, 800 resource groups, 5 minutes for expansion. Beyond them resources are reported as **Ignore**.
- Templates given by `templateLink` are not expanded. A nested deployment that cannot be evaluated early is skipped. The diagnostics
  for that show only in Azure CLI 2.75 or later.
- Treat every `Ignore`, `Deploy` or unsupported entry as "not analysed" and name it in the report.
- `Provider` checks permission for the deployment. `ProviderNoRbac` checks only read permission, so missing write permission appears
  first at apply. `Template` checks syntax only.
- Property noise is common: defaults set by the service show as changes. Explain each one; do not dismiss the list.
- What-if says nothing about quota, capacity, name availability, data loss inside a resource, or downtime.
- State can change between preview and apply. Apply must use the same template hash, soon after the preview.

Stop and hand over to the human when the result has a Delete, a recreate, a change on a stateful resource (database, storage, key vault, disk),
a role assignment or an `Ignore` you cannot explain.

## Assertions on the built template
When the project has no policy tool, build to JSON and test the property that matters with the project's own test runner.
Assert in this order: the number of resources of the type is what you expect, **every** one has the property, and no resource of that
type has the forbidden value. A test that looks for "at least one" passes with one good and one open resource.

## Mutants worth planting
- Set `publicNetworkAccess: 'Enabled'` (or the open value for that resource) in the changed module. The policy step or the assertion must fail.
- Remove a required parameter without a default from a .bicepparam fixture. Require bicep build-params to fail.
