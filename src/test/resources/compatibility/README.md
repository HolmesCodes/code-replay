# Compatibility samples

All inputs here are synthetic. They contain no personal recordings.

- `byu-v1.fixture` is a hand-written, unversioned JSON Lines example following the original BYU snapshot convention. The final buffer is `int b;` followed by a line break.
- `recorder-2.1.0.gz.b64` and `recorder-2.2.0.gz.b64` contain gzip streams from the respective JVM writers. They exercise Cyrillic, a supplementary Unicode character, a one-character edit in `src/demo.cpp` and matching key timings. Base64 keeps the original gzip bytes independent of checkout line endings.

[CompatibilityProbe](../../kotlin/recorder/CompatibilityProbe.kt) starts with these bytes, records a third edit with the current writer and creates a backup. [check_upgrade.py](../../../../tools/check_upgrade.py) pins the decoded SHA-256 values, compares sessions and file history, and checks the restored text, timing and player exports.

When adding a format, keep old samples unchanged. Add a separate synthetic fixture from the old writer and include it in the compatibility checks.
