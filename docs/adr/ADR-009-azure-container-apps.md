# ADR-009: Azure Container Apps

- Status: Proposed (roadmap D10)
- Date: 2026-12-14

## Context

The API is a stateless container that must scale horizontally, run 24/7 and integrate with
Entra ID, Key Vault and Azure Monitor, without the team operating Kubernetes.

## Decision (proposed)

- Run the API on **Azure Container Apps**: one Node.js process per container, minimum 2
  replicas, autoscaling on HTTP concurrency/CPU (initial hypothesis: 1–2 vCPU, 2–4 GiB,
  2–10 replicas, to be validated by load tests).
- Probes: liveness `/health/live`, readiness `/health/ready`, startup probe on liveness.
- Migrations as a Container Apps **job** using the same image before each rollout.
- Managed Identity for Key Vault, PostgreSQL (Entra authentication) and Power BI/Fabric where
  supported. Images in Azure Container Registry; CD authenticates with GitHub OIDC federation.
- Infrastructure as code in Bicep (subject to the organisation's standard).

## Alternatives

AKS (more control, more operations), App Service for Containers (fewer scaling options for
jobs/revisions), Azure Functions (not suited to a long-running API).

## Consequences

- Multiple replicas do not give high availability by themselves: PostgreSQL needs zone-redundant
  HA and backups for the platform to be available 24/7.
- No paid resources are provisioned without explicit authorisation.
