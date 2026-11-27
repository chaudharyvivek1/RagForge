# Security

What is enforced in code, what is a deployment responsibility, and what is not
covered. Written for a multi-tenant RAG deployment (the HR/payroll case), where
the failure that matters is one company reading another company's documents.

## The control that matters: tenant bound to the key

A tenant *filter* is not a security boundary — a client can edit a filter. The
tenant is therefore bound to the API key, and the server injects it:

```bash
RAGFORGE_KEYS='{"sk_acme":{"scope":"rw","tenant":"acme"},
              "sk_globex":{"scope":"rw","tenant":"globex"}}' \
  node dist/src/server.js --dir data --tenant-field tenant --require-auth
```

| surface | what the key's tenant does |
|---|---|
| `/search`, `/search/batch` | injected into every filter; a request naming another tenant → **403** |
| `/count`, `/update`, `/delete` | same injection, same 403 |
| `/lookup` | results filtered to the key's tenant, whatever the body asks for |
| `/upsert` | the tenant is stamped onto every doc; a doc claiming another tenant → **403** |

A key with **no** tenant bound still has to supply the filter itself, and the
server prints a warning naming that key at startup — that is the "trusted
backend" mode, and it is a weaker guarantee. Bind a tenant to every key in a
multi-tenant deployment.

Tested: `a client cannot widen its tenant by editing the filter` — upsert as acme,
then try to search, count and look up as globex.

## Keys

- **Hashed at rest.** Write a key as `sha256:<64 hex>` and only the digest is
  stored; a leaked config file or a log line cannot be replayed as a credential.
  The plaintext form still works for local development.
  ```bash
  node -e "console.log('sha256:'+require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" sk_live_abc
  ```
- **Compared in constant time** (`crypto.timingSafeEqual`) for both plaintext and
  hashed keys.
- **Scopes**: `ro` cannot call `/upsert`, `/update` or `/delete` (403).
- **Rate limit** per key (`rps`), token bucket, `429` + `retry-after`.
- Keys are never logged: the access log prints the key's `name`, and the audit log
  prints the tenant and event, never the token (asserted in the tests).

## Audit trail

```bash
node dist/src/server.js --audit-log /var/log/ragforge/audit.jsonl …
```

One JSON line per event: `{ts, event, tenant, rows, segment, path, requestId}`.
Events: `upsert`, `update`, `delete`, `scope_denied`, `auth_failed`. Appends are
fire-and-forget so an audit write can never fail a request — ship the file to your
log store if you need it tamper-evident.

## Transport and defaults

| item | default | production advice |
|---|---|---|
| auth | off, with a startup warning | `--require-auth` refuses to start without keys |
| CORS | `*` **only when no keys** | with keys, no cross-origin header unless `--cors` is set |
| TLS | not in-process | terminate at nginx/caddy/ALB; keep the app on a private port |
| body limit | 64 MiB | lower it if your documents are small |
| concurrency | 1024 in flight, then 503 | a cheap backpressure valve |
| data directory | any | `chmod 700`, owned by the service user |

## What is *not* covered

- **Encryption at rest.** Payload and vectors are plaintext files. If the disk is
  stolen or the volume snapshot leaks, the data is readable. Full-disk encryption
  (LUKS, EBS encryption) is the practical answer today; encrypting inside the
  engine would also blind the payload index, which is a design change, not a flag.
- **Per-document ACLs.** Tenant isolation is per key. For "this employee may read
  this document", put the ACL in the payload and filter on it
  (`{"acl":{"$in":[userId,"everyone"]}}`) — the payload index answers that.
- **Key rotation with overlap.** Restart with the new key set; old keys stop
  working immediately. Two keys can coexist, so rotation is "add new, remove old".
- **mTLS, OIDC, SSO.** Out of scope; put an identity-aware proxy in front.

## Hardening checklist

1. `--require-auth` and a key per tenant, each with `tenant` set.
2. `--tenant-field` matching the field your documents actually carry.
3. `--audit-log` on a volume you keep.
4. `--backup-dir` on a different disk (`docs/DURABILITY.md`).
5. TLS at the proxy, app bound to a private interface.
6. `chmod 700` on the data directory and `chmod 600` on the env file.
7. Nightly `cli verify` and a restore rehearsal once a quarter.
8. `--rate-limit` as a backstop against a runaway client.
