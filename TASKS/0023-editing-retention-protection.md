# 0023 Editing retention protection

Status: done
Priority: high
Subsystem: storage
Depends on: none
Owner: Copilot
Agent: Copilot

## Context
An explicitly executed retention batch can currently delete an inactive document
while someone has unsaved edits. Presence expires after one minute and is not an
editing lock or a reliable indication that an interrupted editor has finished.

## Acceptance Criteria
- An editor can protect a document from retention deletion with a persistent
  editing hold that survives browser closure, disconnection and timeouts.
- Holds are explicitly released by their editor or cleared by an authorized
  privacy operator; other users can continue editing concurrently.
- Retention execution and hold creation are race-safe across supported providers.
- Editors understand that the hold protects the server document, not unsaved
  browser text; operators can identify and clear abandoned holds.
- Migration and recovery preserve holds; deletion and privacy behavior are
  documented and tested through API, provider and browser boundaries.
- Separate editing sessions must not release one another's holds, including
  multiple tabs signed in as the same user.

## Implementation Notes
- Keep editing holds distinct from authorization, presence, legal holds and
  document inactivity. No deployment or policy approval is implied.
- Preserve the in-progress schema 11 comment changes in task 0022.

## Agent Notes
- User chose persistent protection until the editor releases it or an authorized
  operator clears it, rather than a timeout based on presence.
- Continuing alongside task 0022; preserve its schema-11 migration compatibility.
- Implemented persistent per-session holds with explicit editor release and
  privacy-operator recovery. SQLite, D1 and PostgreSQL retention checks protect
  held documents; migration schema 13 preserves holds and upgrades schema-10/11
  backups. The managed editor acquires protection before editing and warns that
  it does not persist unsaved text. No remote schema or deployment was changed.
- User chose operator-only recovery for interrupted sessions. The editor keeps
  its random protection ID in the originating page and cannot list other IDs.
