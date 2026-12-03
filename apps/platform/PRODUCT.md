# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users and Purpose

Workspace members and managers test managed authentication, workspace creation,
role discovery, JSON document import, and explicit editing permissions without
requiring PAX or another consumer GUI.
Administrators browse users/workspaces and manage workspace membership roles.
Workspace settings support invitations, directory consent, share approval,
contentless audit and explicitly confirmed retention. Account details support
verified-email invitation acceptance and private own-metadata export.

## Capabilities and Constraints

Each consumer operates its own instance and owns its document format. A person
may have different roles in different workspaces. Auth0 handles login; the
platform does not store passwords. The importer is the initial document custodian
and editing requires creator access or an explicit grant. Received documents
remain read-only. The offline demo remains unchanged.

## Interface

This functional test surface uses mithril-materialized 5.1.0 controls and a restrained
layout. Light, dark, and system themes are available, and the theme preference
persists locally. A top-right avatar account menu provides account details,
workspace roles, theme preferences and authorized administration navigation.
Internal navigation retains the in-memory authenticated session.
The `/admin/` area uses searchable paginated tables and a workspace-member
management view. Platform administrators have instance-wide metadata scope;
workspace administrators have only their managed-workspace scope.
Member rows use names or verified email, with technical identifiers kept in
expandable details. Sign-in imports profile fields from the trusted provider's
subject-matched UserInfo response without replacing a chosen display name.
Platform and generic consumer views share the authentication implementation.
Platform-administrator assignment is explicit server-side configuration, with
optional administrator-only workspace creation. Consumer-specific item counts
and import adapters remain separate from opaque document handling.
Settings use labeled, keyboard-accessible tabs and configurable translated copy.
Privacy changes require separately configured operator capability plus active
workspace management membership; no retention duration is enabled by default.
