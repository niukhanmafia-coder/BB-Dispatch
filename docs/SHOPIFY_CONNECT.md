# Connecting Shopify stores ("Connect store")

The Admin / Owner connects each Shopify store from **Carriers & data sources → Shopify
stores**. Pressing **Connect store** sends them to Shopify, Shopify asks them to approve the
app on that store, and Shopify sends them back to the app. The app then keeps an
**expiring offline token** for that store (encrypted in the database) and refreshes it by
itself. Nobody copies tokens by hand.

Only the **Admin / Owner** can connect, reconnect or disconnect a store, or add a new store
(permission `stores.manage`). Everyone else sees the state and is told to ask the Admin /
Owner. Every connect, failure, disconnect, store added and store changed is in the audit log
(without tokens, codes or signatures).

## One-time setup (Admin / Owner, about 10 minutes)

1. **Shopify Dev Dashboard** (<https://dev.shopify.com/dashboard>) **→ the app "Dispatch Control"
   → Configuration / Versions** (or use `shopify.app.toml.example`
   at the repo root with the Shopify CLI):
   - **App URL:** `https://bb-dispatch.vercel.app`
   - **Allowed redirection URL:** `https://bb-dispatch.vercel.app/api/shopify/callback`
   - Turn **off** "Embed app in Shopify admin" (`embedded = false`).
   - **Scopes:** `read_orders`, `read_all_orders`,
     `read_merchant_managed_fulfillment_orders`, `write_merchant_managed_fulfillment_orders`,
     `read_third_party_fulfillment_orders`, `write_third_party_fulfillment_orders`.
   - Do not use the legacy install flow (`use_legacy_install_flow = false`).
   - **Release a version** (Versions → New version, or `shopify app deploy`). Changes do
     nothing until a version is released.
2. **Vercel → Project → Settings → Environment Variables (Production):**
   - `TOKEN_ENCRYPTION_KEY` (optional) — run `openssl rand -base64 32` on your computer and
     paste the output. Mark it Sensitive and keep a copy in your password manager. Without it,
     the app derives the encryption key from `SHOPIFY_CLIENT_SECRET` (HKDF-SHA256), so tokens
     are still encrypted; but if the client secret is ever rotated in the Dev Dashboard, each
     store must be reconnected. A set but invalid value disables Connect store (it never falls
     back silently).
   - `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` — from the app's Settings page.
   - `APP_BASE_URL` = `https://bb-dispatch.vercel.app` (the redirect address is built from
     it; `SHOPIFY_OAUTH_REDIRECT_URI` overrides it if ever needed).
   - Redeploy.
3. Open **Carriers & data sources**. Each store shows **Connect store**. If the button is
   greyed out, the line next to it says which setting is missing.

## Connecting a store

1. Press **Connect store** next to the store.
2. Sign in to Shopify as the store owner (or a staff member allowed to approve apps) and
   press **Install** / **Update**.
3. You come back to the Sources page with "Store connected" (or a plain message saying what
   went wrong). The store now shows **Connected via Shopify approval**, who connected it
   and when.

If Shopify granted fewer permissions than the app asks for, the page says which ones are
missing (for example "read_all_orders" means only the last 60 days of orders can be read).
Update the app's scopes, release a version, and press **Reconnect**.

**Needs reconnect.** If Shopify stops accepting the store's token (the app was uninstalled,
the approval was revoked, or the refresh token expired after a long pause), the store shows
**Needs reconnect** and syncing for that store stops. Press **Reconnect** and approve again.

**Disconnect** removes the saved token for that store from the app and switches the store's
Shopify source off, so the app stops reading its orders. (Only a static
`SHOPIFY_ME_ACCESS_TOKEN` / `SHOPIFY_KSA_ACCESS_TOKEN` set in Vercel keeps ME/KSA reading;
the result message says so.) It does not uninstall the app in Shopify; do that in the
store's Shopify admin (Settings → Apps) if wanted.

**Use the main address.** Press Connect store on the app's main address (the one in
`APP_BASE_URL`, e.g. https://bb-dispatch.vercel.app). From a preview or alias address the
app first moves you to the main address, because Shopify always sends you back there.

**One Shopify store, one store here.** A `.myshopify.com` address can belong to one store
only, including ME's and KSA's addresses set in Vercel (`SHOPIFY_ME_SHOP_DOMAIN`,
`SHOPIFY_KSA_SHOP_DOMAIN`). Adding, editing or connecting a store with an address another
store uses is refused before anything is sent to Shopify.

## Adding another store

Sources → Shopify stores → **Add a store** (Admin / Owner only). Fill in:

| Field | Example | Notes |
|---|---|---|
| Store code | `uk` | 2–10 lower-case letters/numbers, starts with a letter. Shown as "UK". Cannot be changed later |
| Store name | Baby Brezza UK | |
| Shopify address | `babybrezzauk.myshopify.com` | the `.myshopify.com` address, not the shop's own domain |
| Currency | `GBP` | three letters |
| Time zone | `Europe/London` | |
| Order prefix | `#` | as in Shopify's order names |
| Country / country label | `GB` / `UK` | |
| Warehouse, carrier account | DXB, SMSA UAE | where its orders ship from and the carrier account its AWBs use |

The store appears in every store list, filter and switch straight away; admins see it
automatically, other people only after an admin ticks it for them under Admin → Users. Then
press **Connect store** for it. The store's name, Shopify address, time zone and order
prefix can be edited later; the address cannot change while the store is connected to a
different address (disconnect first). ME's and KSA's address is not editable here when it is
set in Vercel (`SHOPIFY_ME_SHOP_DOMAIN` / `SHOPIFY_KSA_SHOP_DOMAIN`); change it there.
Stores are never deleted.

People who are not given a new store keep getting the scheduled ALEX brief: each slot writes
one brief for every store (Admin / Owner) and one for each wider set of stores people have
(for example ME + KSA), and everyone sees the one that covers their stores.

## Which credential the app uses (per store)

1. A static `SHOPIFY_{ME,KSA}_ACCESS_TOKEN` in Vercel, if set (ME and KSA only; unchanged).
2. The token saved by **Connect store**, refreshed automatically about 5 minutes before it
   expires. If it needs reconnecting, the app stops here and says so.
3. The client-credentials grant from `SHOPIFY_{ME,KSA}_CLIENT_ID/SECRET` or the shared
   `SHOPIFY_CLIENT_ID/SECRET` (ME and KSA only; unchanged).

Syncing, **Update AWB** (tracking on Shopify) and **Check live credentials** all use this
same order. The ME and KSA environment variables keep working exactly as before.

## How it is protected

- The Connect button is a same-site link; the app checks on the server that the person is
  the Admin / Owner and that the app is not in demo mode (Connect is disabled in demo
  mode).
- The `state` value sent to Shopify is random, single-use, tied to the store and the person
  who pressed Connect, expires after 10 minutes, and is also kept in an httpOnly,
  SameSite=Lax (Secure in production) cookie. Only its SHA-256 hash is stored.
- On the way back the app checks: signed-in Admin / Owner, same person, state unused and
  unexpired, Shopify's HMAC signature (SHA-256 with the client secret, constant-time
  compare), the shop address matches `^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$` and equals
  the store's address, and the request is recent.
- The code is exchanged once with `expiring=1` (expiring offline tokens), without following
  redirects and with a 10-second limit.
- Tokens are encrypted with AES-256-GCM (random 12-byte IV, bound to the store and shop
  address) using `TOKEN_ENCRYPTION_KEY`, or without it a key derived from
  `SHOPIFY_CLIENT_SECRET` (recorded as key version 0). They never appear in logs, audit entries, error
  messages, the page or any URL.
- Refreshes are locked per store in the database so two servers never use the same refresh
  token twice; the new pair is saved before it is used. A refresh that times out is retried
  with the same refresh token (Shopify keeps the old one valid until the new one is used).

## Rotating the encryption key

1. Set `TOKEN_ENCRYPTION_KEY_PREVIOUS` to the current key, put a new
   `openssl rand -base64 32` value in `TOKEN_ENCRYPTION_KEY`, and raise
   `TOKEN_ENCRYPTION_KEY_VERSION` by one (default 1). Redeploy.
2. Each store's token is re-encrypted with the new key at its next refresh (usually within an hour while the store syncs),
   or press **Reconnect** for each store.
3. Remove `TOKEN_ENCRYPTION_KEY_PREVIOUS` and redeploy.

Moving from the derived key to your own key: just set `TOKEN_ENCRYPTION_KEY` and redeploy.
Rows sealed with the derived key (version 0) keep opening while `SHOPIFY_CLIENT_SECRET` stays
the same, and are re-sealed with the new key at their next refresh.
