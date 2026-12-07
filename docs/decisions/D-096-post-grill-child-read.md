# D-096 The post-grill child read is an allowed direct read

Status: accepted 2026-12-07. Amends D-094 (the shared tick read). Issue: MET-469, part of MET-434.

- **The post-grill child read is direct.** After the grill and plan, the loop reads the parent's
  children once more with `listChildren`. That read does not use the shared tick read: the grill
  and plan can create, cancel or reuse children mid-tick, and the repair must see that change.
  It sits beside the shared read as an allowed direct read, like the stale-read `getIssue`
  checks D-094 already lists.
- **It still counts for transport errors.** The direct read goes through the loop's error-tracked
  Linear wrapper, not the raw client, so a network failure there counts toward the D-058
  three-tick connection reset threshold even when split handling catches and logs it.
- **Interrupted split repair reads directly too on a source with no tick read.** On a TaskSource
  that has no `readTick` (for example the markdown source), the repair reads the children
  immediately before it runs, so a child canceled by an earlier parent's grill in the same tick
  is not reused. With a tick read, the cached children stay valid because every write feeds it.
- **A reused part joins the read before its split adds a successor.** A part found by the
  post-grill read is added to the tick read before the split creates a new successor, so the
  successor's `blockedBy` names a row the second dispatch pass can see (MET-433).

Why: without the direct read a split could reuse a child the grill changed, and a dropped
transport failure on that read would never reset a broken pool. Without adding the late reused
part, its successor could start before its predecessor.
