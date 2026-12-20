# Security Specification: Firestore Triage & Workspace Rules

## 1. Data Invariants
1. Every document under `/users/{userId}/leadStates/{leadId}` and `/users/{userId}/settings/{settingId}` belongs strictly to `{userId}` (`ownerId == request.auth.uid`).
2. Only signed-in users with `email_verified == true` may read or write their own records; there is no blanket cross-user read or list access.
3. Document IDs (`userId`, `leadId`, `settingId`) must match `^[a-zA-Z0-9_\-]+$` and be `<= 128` characters.
4. `ownerId`, `leadId`, and `createdAt` are immutable after creation.
5. `createdAt` and `updatedAt` must equal `request.time` (server timestamps).
6. All string fields enforce explicit `.size()` bounds (`savedDraft <= 4000`, `notes <= 1500`, `subreddit <= 100`, `repliedAt <= 64`, `projectId <= 64`).
7. Array fields enforce explicit max lengths (`pinnedProjectIds <= 10`, `pausedProjectIds <= 30`, `mutedSubreddits <= 50`) and first-element string checks when non-empty.
8. Unknown shadow fields are rejected on both `create` (`keys().hasOnly(...)`) and `update` (`affectedKeys().hasOnly(...)`).
9. Setting document writes are restricted to `settingId == 'workspace'`.

## 2. Adversarial Test Payloads ("Dirty Dozen")
1. **Cross-user read**: Authenticated user B reads `/users/{userA}/leadStates/lead_1` -> `PERMISSION_DENIED`.
2. **Cross-user list**: Authenticated user B lists `/users/{userA}/leadStates` -> `PERMISSION_DENIED`.
3. **Unverified email write**: User with `email_verified: false` creates a lead state -> `PERMISSION_DENIED`.
4. **Identity spoofing**: User A creates doc with `ownerId: userB` -> `PERMISSION_DENIED`.
5. **Shadow field on create**: User A creates doc with extra `isAdmin: true` -> `PERMISSION_DENIED`.
6. **Shadow field on update**: User A updates doc with extra `isVerified: true` -> `PERMISSION_DENIED`.
7. **Invalid ID poisoning**: User A creates doc at `leadStates/bad$id` or 200-char ID -> `PERMISSION_DENIED`.
8. **Oversized draft payload**: User A writes `savedDraft` with 5000 chars -> `PERMISSION_DENIED`.
9. **Client timestamp forgery**: User A writes `createdAt: "2020-01-01T00:00:00Z"` instead of `request.time` -> `PERMISSION_DENIED`.
10. **Immutable field mutation**: User A updates `ownerId` or `createdAt` -> `PERMISSION_DENIED`.
11. **Invalid enum status/outcome**: User A writes `status: "deleted"` or `outcome: "hacked"` -> `PERMISSION_DENIED`.
12. **Oversized array poisoning**: User A writes 100 entries to `mutedSubreddits` -> `PERMISSION_DENIED`.
