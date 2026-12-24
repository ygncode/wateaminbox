import { type Kysely, sql } from "kysely";

const ingressRole = "wateaminbox_channel_ingress";
const workerRole = "wateaminbox_worker_runtime";

/**
 * Route app-level provider webhooks to the account that owns an asset.
 *
 * Some providers (Meta: WhatsApp Cloud API, Messenger, Instagram) deliver
 * every account's events to one callback URL per app, so a delivery cannot
 * be routed by an opaque per-account URL the way `channel_ingress_routes`
 * does. The delivery names the asset instead (a phone number ID, a Page ID),
 * and this table is the only thing that may turn that name into a tenant.
 *
 * The live unique index is the cross-workspace guarantee: one asset is bound
 * to at most one account at a time, in any workspace. Without it two
 * workspaces could connect the same Page and each would receive the other's
 * customers' messages.
 *
 * `subscription_key` names the provider-side subscription the binding
 * depends on when several assets share one (every phone number of a WhatsApp
 * Business Account shares the account's app subscription), so removing one
 * binding does not cut off its siblings.
 *
 * Tenant IDs in these rows are intentionally not foreign-keyed across schemas.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE public.channel_external_bindings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider TEXT NOT NULL,
    channel TEXT NOT NULL,
    external_account_id TEXT NOT NULL,
    subscription_key TEXT,
    company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
    channel_account_id UUID NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending'
      CHECK (state IN ('pending', 'active', 'paused', 'released')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    released_at TIMESTAMPTZ,
    CHECK (length(trim(provider)) > 0),
    CHECK (length(trim(channel)) > 0),
    CHECK (length(trim(external_account_id)) > 0),
    CHECK ((state = 'released') = (released_at IS NOT NULL))
  )`.execute(db);
  await sql`CREATE UNIQUE INDEX channel_external_bindings_live_uidx
    ON public.channel_external_bindings (provider, channel, external_account_id)
    WHERE state <> 'released'`.execute(db);
  await sql`CREATE INDEX channel_external_bindings_account_idx
    ON public.channel_external_bindings (company_id, channel_account_id)
    WHERE state <> 'released'`.execute(db);
  await sql`CREATE INDEX channel_external_bindings_subscription_idx
    ON public.channel_external_bindings (provider, channel, subscription_key)
    WHERE state <> 'released' AND subscription_key IS NOT NULL`.execute(db);

  await sql`REVOKE ALL ON public.channel_external_bindings FROM PUBLIC`.execute(
    db,
  );
  await sql
    .raw(`
    DO $block$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ingressRole}') THEN
        GRANT SELECT, INSERT ON public.channel_external_bindings TO ${ingressRole};
        GRANT UPDATE (state, subscription_key, updated_at, released_at)
          ON public.channel_external_bindings TO ${ingressRole};
        REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER
          ON public.channel_external_bindings FROM ${ingressRole};
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${workerRole}') THEN
        REVOKE ALL ON public.channel_external_bindings FROM ${workerRole};
      END IF;
    END
    $block$
  `)
    .execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE public.channel_external_bindings`.execute(db);
}
