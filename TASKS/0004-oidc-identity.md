# 0004 OIDC and identity

Status: open
Priority: high
Subsystem: identity
Depends on: 0003
Owner: unassigned
Agent: unassigned

## Context
Add standards-based identity for managed deployments while preserving the no-auth standalone mode and avoiding local password storage.

## Acceptance Criteria
- OIDC authorization-code flow uses PKCE; access tokens remain in memory and ID tokens are rejected at API boundaries.
- JWT validation checks signature, allowed algorithm, issuer, audience, expiry, and not-before using bounded cached JWKS.
- JWKS URLs are obtained from trusted configuration/discovery, never from token claims.
- Auth0 EU pilot and Keycloak/approved-IdP alternate fixtures demonstrate acceptance and rejection of invalid issuer, audience, and expiry.
- Identity keys are `(issuer, subject)`; email is not an identity key.

## Implementation Notes
- Do not provision tenants, register production clients, or assert EU-only processing. Tenant, MFA, and approved IdP remain decisions for the owner.

## Agent Notes
- Not started.
