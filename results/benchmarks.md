# dsh-tool-budget v0.1.1 review benchmark comparison

Environment: DSH 0.4.0-rc.1 bundled headless host, synthetic mock provider. One 20,000-character result, then the same cold tool called 10 times. The short window ends after 2 calls, the long window after 10. No recovery was requested in these runs.

Measurement: UTF-16 length of serialized `messages` plus `tools`, including the extra promotion request for disclosure runs. It is not a billing-token measurement. Elapsed times are full-process wall time including startup.

| Group | Requests before → after | Short-window chars before → after | Long-window chars before → after | Large output chars | Restore advertised | Restore declared |
| --- | --- | --- | --- | --- | --- | --- |
| off | 4 → 4 | 171164 → 171164 (0.0%) | 582262 → 582262 (0.0%) | 20000 → 20000 | false → false | false → false |
| disclosure | 5 → 5 | 186734 → 186444 (-0.2%) | 552550 → 552532 (-0.0%) | 20000 → 20000 | false → false | true → false |
| pruning | 4 → 4 | 135182 → 137850 (2.0%) | 450328 → 458332 (1.8%) | 8000 → 8000 | true → true | false → true |
| both | 5 → 5 | 139814 → 142611 (2.0%) | 411790 → 419699 (1.9%) | 8000 → 8000 | true → true | true → true |

Original harness before: pass; after: pass.

Interpretation:

- `off` is unchanged because the plugin is disabled.
- `disclosure` saves schema bytes but adds one promotion request, so its short window is slightly larger. It now registers no restore tool because pruning is off.
- `pruning` shrinks the 20,000-character result to 8,000 and now registers the restore tool it advertises, so its first request is larger by that schema.
- `both` keeps the long-window saving over `off`. The small increase versus v0.1.0 is the new search/list parameters and the catalog hint: about 460 schema characters per request and a longer disclosure header, repeated in history.
- These runs do not request recovery. Restore tool output is therefore absent from the totals; recovery is covered by the harness scenario and unit tests.
