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

This functional test surface inherits the existing demo's restrained light
interface and labeled controls, rather than introducing a new visual identity.
Platform and generic consumer views share the authentication implementation.
Platform-administrator gating and consumer-specific import adapters remain
separate backlog requirements.
