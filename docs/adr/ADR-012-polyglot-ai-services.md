# ADR-012: Polyglot architecture for AI services

- Status: Accepted (implementation deferred to Phase 7)
- Date: 2026-12-14

## Context

AI agents, RAG, embeddings and inference rely on the Python ecosystem and may use GPUs
(NVIDIA T4, subject to model and concurrency validation). Running models inside the Node.js
process would block the event loop and couple deployments.

## Decision

- AI capabilities run as separate **Python + FastAPI** services, deployed independently.
- The Node.js API remains the policy enforcement point: authentication, authorization, tool
  access control, request validation, orchestration and audit. It sends AI services only the
  context and data the user is authorised to see.
- Communication through an `AIAgentGateway` port (`AgentExecutionRequest` /
  `AgentExecutionResult`) over HTTP, streaming or Azure Service Bus depending on the use case,
  with timeouts, circuit breaker and isolation so an AI outage never affects other applications.
- Internal persistence models are not shared with AI services.

## Alternatives

Node.js AI SDKs inside the API (event-loop and resource contention); AI services calling
PostgreSQL directly (bypasses authorization).

## Consequences

Two runtimes to operate; contracts must be versioned and tested on both sides.
