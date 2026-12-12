# Consumer integration — runner and GUI capability gates

Authority: #143–#145, #148–#157, [dependency policy](../../dependency-on-ae-a8n.md), runner/fixture contracts. Parent ido-bata/ae-a8n#337; upstream task projection #617. This fixes the dependency semantics for existing tickets without reducing their acceptance criteria.

## Plan A — runner

The release/1.3.0 package.json already declares exact 0.7.0. #148 completion still requires matching lockfile integrity, registry and fresh-install proof; do not repeat a completed pin change. Do not wait for any B capability to finish runner recovery.

| Task | Ticket | Acceptance / dependency |
| --- | --- | --- |
| T01 | #148 | registry exact version/integrity and package/lock parity, existing dependency test; independent |
| T02 | #149 | fault decision table and bounded suite configuration; no counter increment on normal assertion failure; T01 |
| T03 | #150 | runner/fixture/context/report wiring; preserve original fail/unknown, revoke old handle, fresh fixture before continuing; T02 |
| T04 | #151 | fake fault suite covering launch/crash/unknown/teardown/budget/expected modal/abort and normal assertions; T03 |
| T05 | #143 | candidate packed consumer real-host continuation and cleanup; T04 |

## Plan B — per-operation dependencies

| Task | Ticket | Contract-only prerequisites | Positive real-host prerequisite |
| --- | --- | --- | --- |
| T06 | #152 | T01, published panel observation/capture type contract; T02/T03 for recovery wiring | none for fake assertion work |
| T07 | #153 | T06 | #343 actual resize/capture gate, two measured sizes, image mismatch and restoration/cleanup |
| T08 | #154 | T01, matching published input contract, T06 shared assertion infrastructure and T03 recovery wiring | #344 verified relevant CEP or OS input channel; distinguish channels |
| T09 | #155 | T01, matching published workspace W1 contract, T06/T03 | #345 W1 enabled operation, geometry/menu/restore oracle |
| T10 | #156 | T01, matching published editing W2 contract, T06/T03 | #345 W2/#603 enabled timeline/selection operation; comp.time ±1 frame |
| T11 | #157 | T01, matching published capture/record contract, T06/T03; one GUI operation integration T08/T09/T10 for combined scenario | #346 actual recording and render evidence correlation |
| T12 | #144/#145 | applicable local tasks | fixed packed consumer candidate, independent real-host evidence for each claimed capability |

#153 real-host completion is not a compile/fake dependency of #154–#157. #155 is not a hard dependency of #156. #343–#346 tracking issues need not all close before an independent matching contract task can proceed. A gated but public contract is enough for negative/unsupported and fake contract tests, not positive host claims. Missing public API blocks only integration of that API; no local link, source import or fake success substituted. Each task keeps its original FR/AC; image/render channels, GUI act vs scripting setup, and failure classifications remain separate.

## Release boundary

1.3.0 remains the open train (PR #146), not an approved release. Plan A runner acceptance is independent of unrelated Plan B features. A GUI slice may only be claimed as supported within actual verified scope; unfinished GUI scope remains tracked and is not marked PASS. Exact version/lock, CHANGELOG, release PR scope and verification record must agree before freeze; no feature work added to frozen train. Release-to-main and npm publish remain explicitly authorized.
