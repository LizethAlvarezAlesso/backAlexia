# ADR-019: Inbox freshness — polling first

- Status: Proposed
- Date: 2026-12-22

## Context

The bell must show new notifications without a page reload. Options: polling an inexpensive
endpoint, Server-Sent Events (SSE) or WebSockets. Notifications in phase 1 come from access
changes: they are rare and a delay of a minute is acceptable.

## Decision

- The frontend polls `GET /api/v1/notifications/unread-count` (TanStack Query
  `refetchInterval`, paused while the tab is hidden) and loads the list only when the bell opens.
- The count is one indexed query (`notification_recipients_unread_idx`) with no joins beyond the
  notification row, and needs no extra infrastructure.
- SSE is reconsidered when one of these holds: notifications become time-critical, polling
  traffic becomes significant, or the API runs behind infrastructure that supports long-lived
  connections reliably (Container Apps ingress timeouts, sticky sessions not required).
  WebSockets are not planned: the channel is one-way.

## Consequences

- No new endpoint type, no connection state in the API, works through any proxy.
- Latency equals the polling interval; the frontend chooses it (proposal: 60 s).
