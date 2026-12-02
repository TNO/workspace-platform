# CI and release security gates

Pull requests and pushes to `main` run locked dependency installation, lint, typecheck, tests, builds, and production-dependency auditing across the workspace lockfile. Workflow actions are pinned to immutable commit SHAs.

Publishing a GitHub Release generates and retains a CycloneDX SBOM and reruns the production dependency audit. The workflow does not deploy or publish packages. No scan exceptions are configured; any future exception must name the affected dependency or rule, an owner, a reason, and an expiry, and must be reviewed before being added.

There is no production deployment workflow. If one is introduced, it must target a GitHub environment configured with required reviewers and remain disabled until written deployment approval is recorded. Repository settings and approval evidence are operational responsibilities and are not created by this code.
