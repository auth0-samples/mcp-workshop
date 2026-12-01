# Step 5: Cross App Access (enterprise-managed authorization)

Branch: `step-5-cross-app-access`

Let a user's company decide which AI clients may reach your MCP server, with no consent prompt for the user. The company's identity provider (Okta here) issues an Identity Assertion Authorization Grant (ID-JAG), and Auth0 exchanges it for an access token for your MCP API.

```bash
git diff step-4-tool-permissions step-5-cross-app-access
```

> Cross App Access (XAA) is **Early Access** in Auth0 and needs an Enterprise or B2B plan. Okta documents it for its Integrator Free Plan, which is what this guide uses. Menu names in both consoles change often, so treat the paths below as a guide and search for the setting name if one has moved.

## What changes

| File                 | Change                                                                   |
| -------------------- | ------------------------------------------------------------------------ |
| `xaa/xaa-test.js`    | New. Runs the whole flow from a terminal and calls `whoami`              |
| `xaa/.env.example`   | New. The settings the script reads                                       |
| `xaa/package.json`   | New. `npm start` runs the script                                         |

**The MCP server does not change.** XAA is tenant configuration. Auth0 still issues a normal access token for the audience `http://localhost:3001/mcp`, so token validation and the per-tool permissions from step 4 keep working. The permissions in the token still come from Auth0 roles, not from Okta.

## How it works

The user signs in once with Okta. The client then swaps that identity for an ID-JAG at Okta, and the ID-JAG for an Auth0 access token. The MCP server only ever sees the Auth0 token.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Client as Requesting client<br/>(script or Inspector)
    participant Okta as Okta<br/>(enterprise IdP)
    participant Auth0 as Auth0<br/>(resource authorization server)
    participant MCP as MCP server

    User->>Client: Start the flow
    Client->>Okta: Log in with authorization code and PKCE
    Okta-->>Client: ID token
    Client->>Okta: Token exchange, ID token for ID-JAG<br/>audience = Auth0 issuer, resource = MCP URL
    Note over Okta: Checks the agent's resource connection<br/>and the user's assignments
    Okta-->>Client: ID-JAG (client_id = the Auth0 client)
    Client->>Auth0: POST /oauth/token with the ID-JAG<br/>grant type jwt-bearer
    Note over Auth0: Validates the ID-JAG via the Okta Workforce connection<br/>The user must already exist
    Auth0-->>Client: Access token (roles become permissions)
    Client->>MCP: tools/call with the Bearer token
    MCP-->>Client: Tool result
```

### How the Okta and Auth0 pieces connect

This is what you configure in sections 1 and 2. The thick arrows are the two links that most often go wrong: the agent's resource connection, and the issuer on the Resource App.

```mermaid
flowchart LR
    subgraph Okta["Okta (enterprise IdP)"]
        OU["Test user"]
        ORA["Requesting App<br/>OIDC web app"]
        OAG["AI agent<br/>user access = Requesting App"]
        ORS["Resource App<br/>OIDC web app<br/>XAA card: issuer = Auth0 issuer, with trailing slash"]
    end

    subgraph Auth0["Auth0 (resource authorization server)"]
        ACON["Okta Workforce connection<br/>Cross App Access: Resource Application role"]
        AREQ["Requesting App<br/>regular web app, Cross App Access on"]
        AUSR["Auth0 user with the Okta identity<br/>role: Pizza Orderer"]
        AAPI["MCP API<br/>http://localhost:3001/mcp<br/>tool:whoami, tool:order_pizza"]
    end

    MCP["MCP server<br/>unchanged"]

    OU -->|signs in| ORA
    OAG -->|linked as the user access app| ORA
    OAG ==>|"resource connection: Auth0 client ID and resource identifier"| ORS
    ACON -->|"federates with, using the Resource App client ID and secret"| ORS
    ACON -->|creates on first login| AUSR
    AREQ -->|"presents the ID-JAG"| AAPI
    AUSR -->|"roles give permissions"| AAPI
    ORS ==>|"issuer must equal the Auth0 issuer"| ACON
    AAPI -->|"access token for the MCP URL"| MCP
```

Two values must line up across the two sides:

- The **Auth0 client ID** on the agent's resource connection must be the client that authenticates at Auth0 (the Requesting App in Auth0). Okta copies it into the ID-JAG's `client_id` claim, and Auth0 compares the two.
- The **Issuer URL** on the Resource App must equal Auth0's issuer exactly, trailing slash included. It becomes the ID-JAG's `aud`.

- **Okta decides.** Its admin policy (the agent's resource connection) says whether this client may reach this resource for this user. No redirect to Auth0 is needed.
- **Auth0 trusts Okta** through an Okta Workforce enterprise connection that has the **Cross App Access: Resource Application** role.
- **The user must already exist in Auth0.** Auth0 does not create users just in time for an ID-JAG, so the user logs in once through the connection first.
- **No refresh tokens.** Auth0 issues none for this grant, so the client repeats steps 2 and 3 when the token expires.

## Requirements

- Everything from steps 2 to 4, including the working MCP API in Auth0 (`http://localhost:3001/mcp`) and its roles.
- An Auth0 tenant with XAA available (see the note above).
- An Okta org. Sign up for an **Okta Integrator Free Plan** at <https://developer.okta.com/signup/>.
- Node.js 22 or later.

Throughout this guide, `<auth0-domain>` is your tenant (for example `my-tenant.eu.auth0.com`) and `<okta-domain>` is your Okta org (for example `integrator-1234567.okta.com`).

## 1. Okta: create the apps and the agent

You need two Okta apps and one AI agent. Create them in this order.

### 1.1 Requesting App

This is the app the user signs in to. Its client ID is also the agent's client ID.

1. In the Admin Console open **Applications > Applications > Create App Integration**.
2. Choose **OIDC - OpenID Connect**, then **Web Application**.
3. Name it `XAA Requesting App` and choose **Okta-generated client ID**. Skip the group assignment.
4. Add the sign-in redirect URIs. Add both of these now:
   - `http://localhost:3002/callback` for the script in this repo.
   - `http://127.0.0.1:6274/oauth/callback` for the MCP Inspector (step 4). It must match **exactly**, including `127.0.0.1` and the port.
5. Save, then note the **Client ID** and **Client secret**.
6. On the **Assignments** tab, assign the user you will test with. Use the same login you will sign in with, not a different admin account.

### 1.2 Resource App

This represents your MCP server's authorization server.

1. Create another **OIDC Web Application** named `XAA Resource App`, again with an **Okta-generated client ID**.
2. Set its sign-in redirect URI to `https://<auth0-domain>/login/callback`.
3. Save, then note the **Client ID** and **Client secret**. Auth0 uses these.
4. On the **Assignments** tab, assign the same test user. If you skip this, the ID-JAG exchange fails with `User is not assigned to the client application`.

### 1.3 Turn on XAA on the Resource App

There is no tab called **Resource Server** here, even though some docs mention it.

1. Open the Resource App and go to the **Machine Assignments** tab.
2. In the **Cross-app access (XAA)** card under **Access method**, click **Edit**.
3. Set the status to **Enabled**.
4. Set the **Issuer URL** to `https://<auth0-domain>/`.
   - **Keep the trailing slash.** Auth0's issuer ends with `/`, and Okta compares the audience as an exact string.
   - **You can't change it after saving.** If you get it wrong, create a new Resource App and start this section again.
5. Leave **Audience/tenant ID** and **Scopes** empty, then save.

> Don't use **Applications and Resources > Resource Servers**. That wizard asks for authorize and token endpoints and is for a different, brokered consent model. It has no issuer field, so Okta can't use it for XAA, and you'll get `invalid_target`.

### 1.4 The AI agent

1. Go to **Directory > AI Agents > Register AI Agent** and choose **Register manually**. Name it and assign an owner.
2. **User access:** turn on **Allow users to access this agent**, choose **Select an existing app**, and pick the **XAA Requesting App** (not the Resource App).
3. **Client registration:** this decides how the agent authenticates to Okta, and only one method is active at a time.
   - **Client secret** works with the script and with the MCP Inspector. Use it for this guide.
   - **Public/private key** is more secure. The script supports it (`OKTA_AGENT_KEY` or `OKTA_AGENT_KEY_FILE`), but activating it turns the client secret off, and the Inspector can only use a secret.
4. **Resource connections:** click **Add resource connection**.
   - **Resource type:** **Application**, then **App configured for AI Agent access**.
   - **Application instance:** `XAA Resource App`. It only appears in the list after step 1.3.
   - **Requesting app's client ID registered in the resource app:** the **Auth0 Requesting App's client ID** from step 2.1. Despite the label, this is the client ID outside Okta.
   - **Resource identifier:** `http://localhost:3001/mcp`. It must equal the resource the client sends, character for character.
   - **Scopes:** **Allow any scope**.
5. Activate the agent. Its managed status should read **Active**.

## 2. Auth0: client, connection, and role

### 2.1 Requesting App

1. Create an application of type **Regular Web Application** named `XAA Requesting App`. A confidential client keeps the token exchange simple.
2. In **Settings**, turn on **Cross App Access**.
3. Note the **Client ID** and **Client Secret**.
4. If the app is third-party, grant it access to your MCP API with the `tool:whoami` and `tool:order_pizza` scopes under the API's access policies.

### 2.2 Okta Workforce connection

1. Open **Authentication > Enterprise > Okta Workforce** and create a connection.
   - **Okta domain:** `<okta-domain>`.
   - **Client ID** and **Client secret:** the Okta **Resource App's** values.
   - Turn on the **Cross App Access: Resource Application** role.
2. **Don't promote it to a domain-level connection.** That would open the connection to any third-party app for normal logins, and you want it reachable through XAA only.
3. On the connection's **Applications** tab, enable the Auth0 Requesting App.
4. Check the connection's **Callback URL** matches the redirect URI you set on the Okta Resource App.

Two settings need changing from their defaults. The Dashboard may not show them, so use the Management API.

**Client authentication.** Okta's new web apps authenticate with a client secret, but a new connection may be set to `private_key_jwt`. Login then fails in the Auth0 logs with `The client does not have a JWKSet configured, but the client_assertion requires one`. Set the connection to use the client secret in its settings (`token_endpoint_auth_method: client_secret_post`).

**Session expiry.** The connection can require a `session_expiry` claim that Okta doesn't send. Login then fails with `The upstream Identity Provider did not return a session_expiry claim`. Turn it off with `id_token_session_expiry_supported: false`.

A PATCH to `options` **replaces the whole object**, and the API doesn't give you back a usable client secret. So read the options, add the secret back, and send everything:

```bash
CONNECTION_ID=con_xxxxxxxxxxxx
OKTA_RESOURCE_CLIENT_SECRET=...   # the Okta Resource App's client secret

BODY=$(auth0 api get "connections/$CONNECTION_ID" | jq -c --arg s "$OKTA_RESOURCE_CLIENT_SECRET" \
  '{options: (.options + {client_secret: $s, id_token_session_expiry_supported: false})}')

auth0 api patch "connections/$CONNECTION_ID" --data "$BODY"
```

Check it:

```bash
auth0 api get "connections/$CONNECTION_ID" | jq '.options | {token_endpoint_auth_method, id_token_session_expiry_supported}'
```

### 2.3 Create the user by logging in once

1. On the connection, open the three-dot menu and choose **Try**.
2. Sign in to Okta as the test user, in a private window.
3. Check the user appears under **User Management > Users** with the **Okta-Workforce** identity (`okta|<connection>|<id>`).

Without this you get `invalid_grant: User not found` at the Auth0 token step.

### 2.4 Give the user the tool permissions

The permissions in the token come from Auth0 roles. Okta groups don't carry over.

```bash
ROLE=$(auth0 roles create --name "Pizza Orderer" --description "Can use every tool" --json | jq -r .id)

auth0 roles permissions add "$ROLE" --api-id "http://localhost:3001/mcp" \
  --permissions "tool:whoami,tool:order_pizza"

auth0 users roles assign "okta|<connection>|<okta-user-id>" --roles "$ROLE"
```

If you did step 4, reuse your `Pizza Orderer` role and only assign it. Without a role, the call works but returns `permissions: []`, and the tool answers `You don't have permission to use the 'whoami' tool.`.

## 3. Run the script

```bash
cd xaa
cp .env.example .env
```

Fill in `.env`:

| Variable                                     | Value                                                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `OKTA_ISSUER`                                | `https://<okta-domain>` (the org URL, no `/oauth2/default`)                        |
| `OKTA_CLIENT_ID` / `OKTA_CLIENT_SECRET`      | The Okta **Requesting App's** client ID and secret                                 |
| `OKTA_AGENT_CLIENT_ID`, `OKTA_AGENT_KEY(_FILE)` | Only if the agent uses a private key. Leave empty to use the secret             |
| `AUTH0_DOMAIN`                               | `<auth0-domain>`                                                                   |
| `AUTH0_CLIENT_ID` / `AUTH0_CLIENT_SECRET`    | The **Auth0** Requesting App's client ID and secret                                |
| `MCP_URL`                                    | `http://localhost:3001/mcp`                                                        |
| `SCOPE`                                      | `tool:whoami tool:order_pizza`                                                     |

Each key appears once in the file. If a key is listed twice, the later line wins, so an empty duplicate silently overrides your value. Never commit `.env`. It is git-ignored.

Start the MCP server in one terminal and the script in another:

```bash
cd server && npm run dev
```

```bash
cd xaa && npm start
```

The script opens an Okta login in a private window (Chrome on macOS by default, see `BROWSER_APP` in `.env.example`) and prints the claims at each step:

| Step | What happens                           | Success looks like                          |
| ---- | -------------------------------------- | ------------------------------------------- |
| 1    | Okta login                             | ID token claims                             |
| 2    | ID token exchanged for an ID-JAG       | ID-JAG claims, `aud` is your Auth0 issuer   |
| 3    | ID-JAG exchanged at Auth0              | Access token claims, your `permissions`     |
| 4    | `whoami` is called with the token      | `permissions: ["tool:whoami", ...]`         |

If the browser lands on the Okta dashboard after you sign in, a first login took a detour (for example enrolling an authenticator). The script prints the authorize URL, so paste it into the same window.

## 4. Try it with the MCP Inspector

A recent MCP Inspector can run the whole flow itself. It's an alternative to the script, and the checkboxes may be named differently in your version.

```bash
npx @modelcontextprotocol/inspector --server-url http://localhost:3001/mcp --transport http
```

Open the Inspector at `http://127.0.0.1:6274`, so the redirect URI matches what you registered in Okta.

**Client Settings** (the enterprise IdP):

| Field             | Value                                                          |
| ----------------- | -------------------------------------------------------------- |
| Enable enterprise IdP configuration | on                                           |
| Issuer            | `https://<okta-domain>`                                        |
| IdP Client ID     | The Okta Requesting App's client ID                            |
| IdP Client Secret | Its client secret (so the agent's **Client secret** method must be active) |

**Server Settings > OAuth Settings** (the resource authorization server, which is Auth0):

| Field                         | Value                                                           |
| ----------------------------- | --------------------------------------------------------------- |
| Enterprise-managed authorization | on                                                           |
| Resource AS Client ID/Secret  | The **Auth0** Requesting App's client ID and secret             |
| Scopes                        | `tool:whoami tool:order_pizza`, separated by a space, **no commas** |

Connect, then call `whoami` and `order_pizza`.

- **Reconnecting skips the login.** The Inspector caches the Okta ID token. To force a new login, click **Clear stored OAuth state** and sign out of Okta at `https://<okta-domain>/login/signout`.
- **Known issue with trailing-slash issuers.** The Inspector removes the trailing slash from the authorization server URL before it sends it as the `audience` in leg 2. Versions 2.13.0 to 2.17.0 all do this (`core/auth/ema/emaFlow.ts`). Auth0's issuer ends with `/`, so Okta answers `invalid_target` ("The token request contains an invalid target."). It's tracked in [modelcontextprotocol/inspector#3098](https://github.com/modelcontextprotocol/inspector/issues/3098). You can confirm it in the Inspector's network export: the `audience` reads `https://<auth0-domain>` with no slash. The script sends the slash and isn't affected, so use the script until a fixed Inspector is released. If you patch a local copy of the Inspector instead, expect to lose the change when it updates.

## Using a CIMD client instead of a client secret

Step 3 registered a Client ID Metadata Document (CIMD) client. In principle it can also be the Requesting App, with no client secret anywhere. The Auth0 docs list CIMD clients as supported Requesting Apps.

**This did not work in testing.** The setup below got all the way to Auth0's token endpoint and was refused there. Treat it as unverified, and use the regular web app from step 2.1 for this guide.

What was set up:

- The CIMD application in Auth0 with **Cross App Access** on, `token_endpoint_auth_method: none`, and explicit user and client grants on the MCP API.
- On the Okta agent's resource connection, the client ID registered in the resource app set to the CIMD URL (the external client ID, for example `https://cimd.example.com/client-metadata`). Okta then put that URL in the ID-JAG's `client_id` claim.
- In the MCP Inspector, **Resource AS Client ID** set to the CIMD URL and the secret left empty.

Auth0 then failed the exchange. Its log entry (`idjag_exchange_failed`) shows it found the right client, so this isn't a wrong-client problem:

```
client_name: <your CIMD application>
client_is_first_party: false
details.requested_client_id: https://cimd.example.com/client-metadata
description: Identity Assertion Authorization Grant is not enabled for the requesting application.
```

The same flag reads as active on that application in the API and the Dashboard. The difference from the working client is that it's **third-party and public**. One untested idea is that Auth0 requires an authenticated (`private_key_jwt`) client here. No released MCP Inspector can test that yet, because private-key client authentication at this step was merged after Inspector 2.17.0.

If you change the client, change both sides together: the client ID on the Okta resource connection must be exactly what the client presents to Auth0, or Auth0 answers `"client_id" does not match the requesting application`. Okta locks that field after saving, so delete the resource connection and add it again.

## Troubleshooting

Errors in the order you're likely to hit them:

| Where        | Error                                                                 | Cause and fix                                                                                              |
| ------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Script start | `Failed to parse URL`                                                 | `OKTA_ISSUER` has no `https://` (the script now adds it). Check for duplicate keys in `.env`               |
| Okta login   | `The 'redirect_uri' parameter must be a Login redirect URI`           | Add the exact redirect URI to the Okta **Requesting App** (step 1.1)                                       |
| Okta login   | `You are not allowed to access this app`                              | The user isn't assigned to the Requesting App, or its sign-on policy denies them. Check the Okta **System Log** |
| Step 1       | `invalid_client` on the code exchange                                 | The agent's **Client secret** method isn't active, or the secret is old. Reactivate it and copy the current value |
| Step 2       | `invalid_target`: `must include a valid audience of the authorization server` | The Okta issuer on the Resource App is missing the trailing slash, or the connection isn't saved (step 1.3, 1.4) |
| Step 2       | `invalid_target`: `The token request contains an invalid target`      | The `resource` sent doesn't equal the **Resource identifier** on the agent's resource connection, or the Inspector's audience lost its slash |
| Step 2       | `requested_token_type is invalid or not supported`                    | You called a custom authorization server (`/oauth2/default`). Use the org URL as the issuer                 |
| Step 2       | `invalid_client: Invalid value for 'client_id'`                       | A key is configured but the agent's **Public/private key** method isn't active. Match the active method    |
| Step 2       | `User is not assigned to the client application`                      | Assign the user to the **Resource App** as well (step 1.2)                                                 |
| Step 3       | `invalid_grant: User not found`                                       | Log in once through the Okta Workforce connection with **Try** (step 2.3)                                  |
| Step 3       | `invalid_grant: "client_id" does not match the requesting application`  | The client authenticating at Auth0 differs from the `client_id` Okta put in the ID-JAG. Make the Okta resource connection's client ID equal the Auth0 client you use |
| Step 3       | `unauthorized_client: Identity Assertion Authorization Grant is not enabled` | Turn on **Cross App Access** for the Auth0 client. A third-party public CIMD client still failed with the flag on (see above) |
| Auth0 login  | `The client does not have a JWKSet configured`                        | The connection uses `private_key_jwt`. Switch it to the client secret (step 2.2)                           |
| Auth0 login  | `did not return a session_expiry claim`                               | Set `id_token_session_expiry_supported` to `false` (step 2.2)                                              |
| Step 4       | `permissions` is empty / tool refused                                 | The Auth0 user has no role. Assign one (step 2.4)                                                          |

When the message isn't enough, read the logs on both sides:

- **Okta:** **Reports > System Log**, filter on your user. The `app.oauth2.token.grant` events name the reason (`token_exchange_invalid_audience`, `user_not_assigned`, `invalid_target`). Export it as CSV if you want to search it.
- **Auth0:** **Monitoring > Logs**. The failed-login entries show the connection's `token_endpoint_auth_method` and the exact upstream error.

## Checkpoint

A user's Okta login, with no Auth0 consent screen, gives a client an Auth0 access token for your MCP server. The server enforces the same per-tool permissions as before, and you can see them in `whoami`. That completes the workshop.
