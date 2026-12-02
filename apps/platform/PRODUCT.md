# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users and Purpose

Workspace members and managers test managed authentication, workspace creation,
role discovery, JSON document import, and explicit editing permissions without
requiring PAX or another consumer GUI.

## Capabilities and Constraints

Each consumer operates its own instance and owns its document format. A person
may have different roles in different workspaces. Auth0 handles login; the
platform does not store passwords. The importer is the initial document custodian
and editing requires creator access or an explicit grant. Received documents
remain read-only. The offline demo remains unchanged.

## Interface

This functional test surface uses mithril-materialized controls and a restrained
layout. Light, dark, and system themes are available, and the theme preference
persists locally. Technical account identifiers are available in collapsed
Account details rather than the normal signed-in message.
Platform and generic consumer views share the authentication implementation.
Platform-administrator gating and consumer-specific import adapters remain
separate backlog requirements.
