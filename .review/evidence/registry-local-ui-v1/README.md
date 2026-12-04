# Existing pinned-AppHost fixture screenshots

These are operator-supplied, pre-publication screenshots from the **real pinned local
AppHost**, host revision `0b7f0b9af11b11ee2a897404f23bb8a2ca388d4a`, using an offline
fake agent and controlled fixture registries with synthetic runtime paths.

| Asset | Source state | Captured state |
| --- | --- | --- |
| [before.png](before.png) | Base `bfb9c665bd8f67576b2ac7ab708773aebf8c53dc` | Registry added; apps loading |
| [after-reviewed-stage8.png](after-reviewed-stage8.png) | Reviewed product tree `6305010a9eee85f1b590147d057d273f457d447f` | Registry added; apps checking |

![Before: loading immediately after registry add](before.png)

![Reviewed stage 8: checking immediately after registry add](after-reviewed-stage8.png)

These images are **not** a full journey proof, a visual redesign score, or acceptance
of the final published commit. They show the immediate loading/checking state, not
completed installation or recovery. Source test-result locations in `manifest.json`
are relative to the original evidence root; personal workstation prefixes are omitted.
PNG bytes are unchanged. The original absolute locations remain in the private
operator attachment, not in this repository.

The 44 product browser tests use separate loopback fixtures. Do not conflate those
tests with these real pinned-AppHost screenshots. Independent local original 17 and
supplemental 4 acceptance tests on the final published head remain **PENDING**.
Two-principal/private-fixture isolation and disposable indexing lifecycle are **NOT
RUN**. The PR must stay open and unmerged indefinitely; no merge is required.

Run `python3 .review/evidence/registry-local-ui-v1/verify.py` from the repository root
to verify image bytes, PNG structure, source revisions and the unchanged product patch.
