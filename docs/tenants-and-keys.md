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

Custom tenants and API keys are provisioned directly against the database - no running server required. The CLI ships as the package's `zs` binary: install the package and run `zs tenant` / `zs key` anywhere, or use `npm run tenant` / `npm run key` inside this repository (equivalent, no install needed). The CLI uses the same `DATABASE_URL` as the server, so point it at whichever environment you are provisioning. Inside this repository, `npm run tenant` and `npm run key` load `.env` automatically when present (real environment variables take precedence); the standalone `zs` binary expects `DATABASE_URL` in the environment (export it, pass it inline, or use `tsx --env-file-if-exists=.env src/cli.ts ...` in a checkout):

```bash
# Create a tenant (id defaults to a slug of the name; creates no API keys)
zs tenant create "Acme Inc"

# Create a tenant with an explicit id
zs tenant create "Acme Inc" --id acme

# Create an org-wide (always read-only) or project-scoped API key for an existing tenant
zs key create --tenant acme --name "Admin Dashboard (Read-Only)"
zs key create --tenant acme --project my-e2e-project --name "E2E CI Key"
zs key create --tenant acme --project my-e2e-project --read-only --name "Viewer Key"

# Supply the key from an environment variable (preferred over --key)
zs key create --tenant acme --project my-e2e-project --name "E2E CI Key" --key-env ZEN_TENANT_KEY

# Or pass a self-supplied plaintext key directly (discouraged: visible in shell history)
zs key create --tenant acme --name "dashboard" --key "your-plaintext-key"

# List tenants or keys (optionally filter by tenant or project)
zs tenant list
zs key list --tenant acme
zs key list --tenant acme --project my-e2e-project

# Revoke an API key by its key id
zs key revoke <keyId>
```

The plaintext key (generated or supplied) is printed exactly once and is stored only as its SHA-256 hash. Prefer generated keys or `--key-env` over `--key`: command-line values are visible in process listings and shell history, and self-supplied keys should be long and random. Note that seeding the default dev tenant and provisioning custom tenants are independent: the CLI works alongside the bootstrap and does not replace any tenant or key.

## Provisioning & Key Strategy

`zs tenant create` creates **only** the tenant record - no API keys are created automatically. Keys can only be created for tenants that already exist - run `zs tenant create` first; `zs key create --tenant <id>` fails with `Tenant "<id>" not found.` otherwise. Provision every key explicitly with `zs key create --tenant <id> ...`, choosing the scope each consumer needs:

- **Without `--project`**: the key is **org-wide and always read-only** - used by team leads, managers, and dashboards to review every project. It reads across all of the tenant's projects (and may run `POST /api/v1/query`) but can never write.
- **With `--project <projectId>`**: the key is **project-scoped** and read/write by default (add `--read-only` to restrict it to reads).

Recommended pattern: create the tenant first, then add only the keys you actually need - a project-scoped CI key plus an individual key for each team member who submits runs, and an org-wide read-only key if you want cross-project review or dashboards. Write keys exist only where explicitly created, and no unused org-wide key is left behind.

| Deployment shape                    | Cross-project read key (optional) | Per-project keys                      |
| ----------------------------------- | --------------------------------- | ------------------------------------- |
| Single tenant, single project       | org-wide read-only                | CI key + team member keys             |
| Single tenant, multiple projects    | org-wide read-only                | CI key + team member keys per project |
| Multiple tenants, one project each  | org-wide read-only (per tenant)   | CI key + team member keys per tenant  |
| Multiple tenants, multiple projects | org-wide read-only (per tenant)   | CI key + team member keys per project |

### Guiding principles

- **Least privilege by key type.** Write access requires a project-scoped key (org-wide keys are always read-only). Use read/write keys to submit runs - by CI runners and by team members - and read-only keys for dashboards and analytics.
- **One key per person, per project (recommended default).** Give each team member their own project-scoped read/write key instead of sharing one. This ties each run to a credential, lets you revoke a single person when they leave, and keeps `zs key list` a clean audit trail. See [Shared vs individual team keys](#shared-vs-individual-team-keys) for the tradeoff.
- **Keep a separate key for CI.** Create a dedicated project-scoped read/write key for CI jobs so CI runs are distinguishable from locally submitted runs, and CI credentials can be rotated without affecting people.
- **Write keys are scoped to a single project.** The server binds each write key to one project and rejects runs submitted for any other project, so a key can never span projects - and a leak can never expose more than one. Provision a separate key per project.
- **Every key has a unique value.** Each key is stored with a unique hash of its value, so no two keys can share the same plaintext - reusing an existing value (for example via `--key` or `--key-env`) fails with `An API key with that value already exists. Provide a unique key or omit --key/--key-env to generate one.`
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

- **Production**: run `zs migrate`, create a tenant with `zs tenant create ...`, then provision at least one API key with `zs key create ...`. The startup preflight refuses to start when no active (non-revoked) API key exists, so both steps must happen before the first start. Use generated keys or `--key-env` and store the one-time plaintext immediately.
- **Never rely on the development seed keys in production.** `zr_live_dev_api_key_12345` and `zr_live_dev_admin_key_12345` are public defaults documented in [Contributing](../CONTRIBUTING.md); the bootstrap is skipped when `NODE_ENV=production`, and production deployments should set no development key variables at all.
- **Local development**: zero-config is fine - `npm run dev` seeds `default-tenant` with a project-scoped read/write key and an org-wide read-only admin key. The documented defaults are acceptable only there.

**Team-hosted server (recommended model)**

A team-hosted server typically provisions three kinds of keys per tenant: an org-wide read-only key for cross-project review (team leads, managers, dashboards), a dedicated CI key per project, and an individual read/write key per team member who submits runs.

```bash
zs tenant create "Acme"
zs key create --tenant acme --name "Org Dashboard"            --key-env ZEN_ACME_READ_KEY    # org-wide read-only
zs key create --tenant acme --project web --name "Web CI"     --key-env ZEN_ACME_WEB_CI_KEY
zs key create --tenant acme --project web --name "Alice (QA)" --key-env ZEN_ACME_ALICE_KEY
zs key create --tenant acme --project web --name "Bob (Dev)"  --key-env ZEN_ACME_BOB_KEY
```

CI submits runs with the `Web CI` key; Alice and Bob use their own keys; a lead or dashboard uses the org-wide read-only key to review all of Acme's projects.

**Single tenant, single project**

```bash
zs tenant create "Acme"
zs key create --tenant acme --project web --name "Web CI" --key-env ZEN_ACME_WEB_KEY
```

The CI runner uses the project-scoped read/write key; each team member adds their own project key. Add an org-wide read-only key (`zs key create --tenant acme --name "Dashboard"`) only if you need cross-project reads or `POST /api/v1/query`.

**Single tenant, multiple projects**

```bash
zs tenant create "Acme"
zs key create --tenant acme --name "Org Dashboard"            --key-env ZEN_ACME_READ_KEY    # org-wide read-only
zs key create --tenant acme --project web    --name "Web CI"    --key-env ZEN_ACME_WEB_KEY
zs key create --tenant acme --project mobile --name "Mobile CI" --key-env ZEN_ACME_MOBILE_KEY
```

One CI key per project; each team member adds an individual project key. The org-wide read-only key serves cross-project dashboards (`GET /api/v1/projects`, `GET /api/v1/history`, `?projectId=` filters) and `POST /api/v1/query`.

**Multiple tenants, single project each**

Treat each tenant as a fully isolated organization - isolation is automatic, since every query is scoped by `tenantId` and keys never cross tenants. Apply the single-project recipe per tenant: `zs tenant create "Org A"`, then create its project CI key, individual team keys, and (optionally) an org-wide read-only key. Keys cannot be shared between tenants.

**Multiple tenants, multiple projects**

Apply the multi-project recipe per tenant independently. Governance matters more at this scale: decide who provisions keys, where plaintexts live (secret manager), and the rotation cadence. `zs tenant list` and `zs key list --tenant <id>` are the audit surfaces. Deleting a tenant cascades to its keys and all of its runs - treat tenant deletion as destructive.
