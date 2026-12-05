# Managed instance catalogue

The platform stores one opaque, immutable catalogue history per instance.
It does not interpret taxonomy or grant access to any script/document.

## Read

`GET /api/v1/instance/catalogue` returns the current version. Add
`?version=<catalogueVersion>` to read a historical version. Both require an
active member of any workspace in the instance. Responses use `Cache-Control:
no-store`.

```json
{
  "catalogueVersion": "opaque-version-id",
  "content": { "schemaVersion": 1, "taxonomy": {} },
  "createdAt": "2026-12-05T00:00:00.000Z"
}
```

The platform treats `content` as JSON only. Consumers own its schema, reference
validation and mapping to their domain model.

## Publish

`PUT /api/v1/instance/catalogue` requires an active workspace owner or
administrator and accepts:

```json
{
  "expectedVersion": null,
  "catalogueVersion": "opaque-version-id",
  "content": { "schemaVersion": 1, "taxonomy": {} }
}
```

`expectedVersion` must be `null` for initial publication or the currently
active version for a replacement. A successful publication appends a version
and atomically advances the current pointer. Existing version IDs cannot be
reused. A stale pointer or reused version returns `409`; an unauthorized
operation returns `403`. Content is bounded to 1.9 MB and 64 levels of nesting.
Every publication is recorded in a contentless instance audit table.

Catalogue permissions are independent of document permissions: membership
allows catalogue reads, and workspace owner/admin status allows publication,
but neither grants access to scripts. Consumers must authorize each script
read/write through its own workspace/document operations and resolve related
scripts independently.

## Migration

Workspace migration does not include instance catalogues. Export is refused
while the source has an active catalogue so opaque managed documents cannot be
migrated while silently losing their pinned catalogue dependencies. No
automatic cross-instance merge or overwrite is performed.
