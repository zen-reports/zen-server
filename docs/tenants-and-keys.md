# Tenants & Keys

Provision tenants and API keys with the `zs` CLI, then choose a key strategy for your deployment.

Server environment variables - including the `DATABASE_URL` the CLI reads - are documented in [Configuration](configuration.md).

## Contents

- [Tenant & Key Management CLI](#tenant--key-management-cli)
- [Provisioning & Key Strategy](#provisioning--key-strategy)
  - [Guiding principles](#guiding-principles)
  - [Shared vs individual team keys](#shared-vs-individual-team-keys)
  - [Scenario recipes](#scenario-recipes)

## Tenant & Key Management CLI

Custom tenants and API keys are provisioned directly against the database - no running server required. The CLI ships as the package's `zs` binary: install the package and run `zs tenant` / `zs key` anywhere, or use `npm run tenant` / `npm run key` inside this repository (equivalent, no install needed). The CLI uses the same `DATABASE_URL` as the server, so point it at whichever environment you are provisioning:

```bash
# Create a tenant (id defaults to a slug of the name) with an auto-created org-wide read-only API key
zs tenant create "Acme Inc"

# Explicit tenant id, key name, and a self-supplied plaintext key
zs tenant create "Acme Inc" --id acme --key-name dashboard --key "your-plaintext-key"

# Supply the key from an environment variable instead (preferred over --key)
zs tenant create "Acme Inc" --key-env ZEN_TENANT_KEY

# Create an additional org-wide (always read-only) or project-scoped API key for an existing tenant
zs key create --tenant acme --name "Admin Dashboard (Read-Only)"
zs key create --tenant acme --project my-e2e-project --name "E2E CI Key"
zs key create --tenant acme --project my-e2e-project --read-only --name "Viewer Key"

# List tenants or keys (optionally filter by tenant or project)
zs tenant list
zs key list --tenant acme
zs key list --tenant acme --project my-e2e-project

# Revoke an API key by its key id
zs key revoke <keyId>
zs tenant revoke <keyId>
```

The plaintext key (generated or supplied) is printed exactly once and is stored only as its SHA-256 hash. Prefer generated keys or `--key-env` over `--key`: command-line values are visible in process listings and shell history, and self-supplied keys should be long and random. Note that seeding the default dev tenant and provisioning custom tenants are independent: the CLI works alongside the bootstrap and does not replace any tenant or key.

## Provisioning & Key Strategy

`zs tenant create` provisions a tenant **together with exactly one API key** in a single transaction, and that key's scope depends on whether `--project` is passed:

- **Without `--project`**: the auto-created key is **org-wide and always read-only** - the tenant's cross-project read key, used by team leads, managers, and dashboards to review every project. It reads across all of the tenant's projects (and may run `POST /api/v1/query`) but can never write.
- **With `--project <projectId>`**: the auto-created key is **project-scoped** and read/write by default (add `--read-only` to restrict it to reads).

Recommended pattern: create tenants **without** `--project`, so every tenant gets an org-wide read-only cross-project key, then add project keys deliberately with `zs key create --tenant <id> --project <projectId> ...` - a dedicated CI key plus an individual key for each team member who submits runs. This keeps one consistent model across every deployment shape: each tenant has an org-wide read-only key, and write keys exist only where explicitly created.

| Deployment shape                    | Tenant's auto-created key | Per-project keys                      | Cross-project read key |
| ----------------------------------- | ------------------------- | ------------------------------------- | ---------------------- |
| Single tenant, single project       | org-wide read-only        | CI key + team member keys             | org-wide read-only     |
| Single tenant, multiple projects    | org-wide read-only        | CI key + team member keys per project | org-wide read-only     |
| Multiple tenants, one project each  | org-wide read-only (each) | CI key + team member keys per tenant  | org-wide read-only     |
| Multiple tenants, multiple projects | org-wide read-only (each) | CI key + team member keys per project | org-wide read-only     |

### Guiding principles

- **Least privilege by key type.** Write access requires a project-scoped key (org-wide keys are always read-only). Use read/write keys to submit runs - by CI runners and by team members - and read-only keys for dashboards and analytics.
- **One key per person, per project (recommended default).** Give each team member their own project-scoped read/write key instead of sharing one. This ties each run to a credential, lets you revoke a single person when they leave, and keeps `zs key list` a clean audit trail. See [Shared vs individual team keys](#shared-vs-individual-team-keys) for the tradeoff.
- **Keep a separate key for CI.** Create a dedicated project-scoped read/write key for CI jobs so CI runs are distinguishable from locally submitted runs, and CI credentials can be rotated without affecting people.
- **Write keys are scoped to a single project.** The server binds each write key to one project and rejects runs submitted for any other project, so a key can never span projects - and a leak can never expose more than one. Provision a separate key per project.
- **Every key has a unique value.** Each key is stored with a unique hash of its value, so no two keys can share the same plaintext - you cannot reuse one key's value (for example via `--key-env`) to create a second key.
- **Never pass plaintext via `--key`.** Use generated keys or `--key-env`; the plaintext is printed exactly once, so store it in your secret manager or CI secrets immediately.
- **Rotate by creating a new key and revoking the old** (`zs key revoke <keyId>`); there is no in-place key mutation. Revoke immediately on a suspected leak.
- **Runners read keys from the environment** (`ZEN_REPORTER_API_KEY` sourced from CI secrets), never committed to the repository.

### Shared vs individual team keys

The default recommendation is one key per team member, but some teams share a single project key. Both work; the tradeoff below should help you choose:

| Consideration        | Individual keys (recommended)                                            | Shared team key                                                                  |
| -------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Setup                | One key per member                                                       | One key for the whole team                                                       |
| Run attribution      | Credential maps to a person; `executorName` / `executorEmail` add detail | Self-reported executor fields only - anyone holding the key can submit as anyone |
| Offboarding / leak   | Revoke that one key                                                      | Rotate the shared key; everyone must update                                      |
| Audit (`lastUsedAt`) | Per person                                                               | Per key - cannot tell which member used it                                       |
| Blast radius         | One member's project access                                              | Full project write access for whoever holds it                                   |

Sharing is reasonable for small, trusted teams that do not need per-person attribution or individual revocation. If attribution, offboarding, or strict least privilege matter, prefer individual keys.

### Scenario recipes

**Fresh install (no tenants or keys yet)**

- **Production**: run `zs migrate`, then provision explicitly with `zs tenant create ...`. The startup preflight refuses to start when no active (non-revoked) API key exists, so provisioning must happen before or alongside the first start. Use generated keys or `--key-env` and store the one-time plaintext immediately.
- **Never rely on the development seed keys in production.** `zr_live_dev_api_key_12345` and `zr_live_dev_admin_key_12345` are public defaults documented in [Contributing](../CONTRIBUTING.md); the bootstrap is skipped when `NODE_ENV=production`, and production deployments should set no development key variables at all.
- **Local development**: zero-config is fine - `npm run dev` seeds `default-tenant` with a project-scoped read/write key and an org-wide read-only admin key. The documented defaults are acceptable only there.

**Team-hosted server (recommended model)**

A team-hosted server typically provisions three kinds of keys per tenant: an org-wide read-only key for cross-project review (team leads, managers, dashboards), a dedicated CI key per project, and an individual read/write key per team member who submits runs.

```bash
zs tenant create "Acme"                                        # org-wide read-only cross-project key
zs key create --tenant acme --project web --name "Web CI"     --key-env ZEN_ACME_WEB_CI_KEY
zs key create --tenant acme --project web --name "Alice (QA)" --key-env ZEN_ACME_ALICE_KEY
zs key create --tenant acme --project web --name "Bob (Dev)"  --key-env ZEN_ACME_BOB_KEY
```

CI submits runs with the `Web CI` key; Alice and Bob use their own keys; a lead or dashboard uses the org-wide read-only key to review all of Acme's projects.

**Single tenant, single project**

```bash
zs tenant create "Acme"                                   # org-wide read-only cross-project key
zs key create --tenant acme --project web --name "Web CI" --key-env ZEN_ACME_WEB_KEY
```

The CI runner uses the project-scoped read/write key; each team member adds their own project key; the dashboard uses the org-wide read-only key.

**Single tenant, multiple projects**

```bash
zs tenant create "Acme"                                    # org-wide read-only cross-project key
zs key create --tenant acme --project web    --name "Web CI"    --key-env ZEN_ACME_WEB_KEY
zs key create --tenant acme --project mobile --name "Mobile CI" --key-env ZEN_ACME_MOBILE_KEY
```

One CI key per project; each team member adds an individual project key. The org-wide read-only key serves cross-project dashboards (`GET /api/v1/projects`, `GET /api/v1/history`, `?projectId=` filters) and `POST /api/v1/query`.

**Multiple tenants, single project each**

Treat each tenant as a fully isolated organization - isolation is automatic, since every query is scoped by `tenantId` and keys never cross tenants. Apply the single-project recipe per tenant: `zs tenant create "Org A"` for the org-wide read-only key, then a CI key and individual team keys for its project. Keys cannot be shared between tenants.

**Multiple tenants, multiple projects**

Apply the multi-project recipe per tenant independently. Governance matters more at this scale: decide who provisions keys, where plaintexts live (secret manager), and the rotation cadence. `zs tenant list` and `zs key list --tenant <id>` are the audit surfaces. Deleting a tenant cascades to its keys and all of its runs - treat tenant deletion as destructive.
