# Security policy

RagForge stores the vectors and payloads that a RAG application retrieves, which
in a multi-tenant deployment means it can hold several companies' documents in one
directory. Security bugs here are data-disclosure bugs, so they are handled first.

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Email **vivekchaudhary.b@gmail.com** with:

- the version or commit you are running (`node dist/src/cli.js --help` shows the build),
- what you did, what you expected, what happened,
- the smallest reproduction you can manage — a filter, a key configuration, or a
  sequence of HTTP calls is enough.

You get an acknowledgement within **3 working days**, an assessment within
**10 working days**, and credit in the release notes unless you ask otherwise.
Please give 90 days before public disclosure.

## Supported versions

| version | supported |
|---|---|
| 1.2.x | yes |
| < 1.2 | no — 1.2 added key-bound tenants, hashed keys, fsync durability and backups |

## What is already enforced

Full detail in [`docs/SECURITY.md`](docs/SECURITY.md); the short list:

- **Tenant isolation bound to the API key.** The server injects the key's tenant
  into every filter; a request naming a different tenant gets `403`. A
  client-supplied tenant is never trusted when the key carries one.
- **Hashed API keys** (`sha256:<hex>`) with constant-time comparison; keys never
  appear in logs or in the audit trail.
- **Scopes** (`ro` / `rw`), **per-key rate limits**, request body limits and a
  concurrency cap.
- **Audit log** of upserts, updates, deletes, refused scopes and failed auth.
- **`--require-auth`** refuses to start without keys; CORS stops being `*` once
  keys are configured.

## Known limitations, stated on purpose

- **No encryption at rest.** Segments and payloads are plaintext files. Use
  full-disk or volume encryption; encrypting inside the engine would blind the
  payload index, which is a design change rather than a flag.
- **No per-document ACLs.** Isolation is per key/tenant. For "this employee may
  read this document", put the ACL in the payload and filter on it.
- **The writer lock is per host.** Two hosts on one shared directory can both
  believe they hold it. One writer per directory.
- **No TLS in-process.** Terminate TLS at a proxy and keep the port private.

## Tests that back the claims

`npm run test:prod` includes cross-tenant attempts (search, count, lookup, upsert),
hashed-key authentication, read-only-key write refusal, rate limiting, audit-log
content, and a check that the raw key never reaches the log. `npm test` covers the
same surfaces over HTTP.
