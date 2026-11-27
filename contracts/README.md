# Energy ↔ Youfu Contract Fixtures

`energy-work-order-v1.json` is the cross-repo contract between
`energy-platform-v3` and `youfu_backend_dev_v2`.

Rules:

1. The same file and `.sha256` must exist in both repos, byte-for-byte.
2. Any intentional contract change requires updating both repos and the hash.
3. CI on both sides verifies:
   - the file hash matches `.sha256`;
   - phases/milestones/assignment sources/claim sources match code enums;
   - phase→link-status mapping matches both implementations.
4. Do not edit only one side. A one-sided edit must fail the contract test.

The hash is SHA-256 over the exact JSON file bytes (including trailing newline).
