// Runs the Cross App Access (ID-JAG) flow end to end:
//   Okta login (ID token) -> Okta token exchange (ID-JAG) -> Auth0 jwt-bearer (access token) -> MCP call
import { createServer } from "node:http";
import { createHash, createPrivateKey, createSign, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { exec } from "node:child_process";

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`Missing env var ${name} (see .env.example)`);
  return value;
};

const OKTA_ISSUER = env("OKTA_ISSUER")
  .replace(/^(?!https?:\/\/)/, "https://")
  .replace(/\/$/, "");
const OKTA_CLIENT_ID = env("OKTA_CLIENT_ID");
const OKTA_CLIENT_SECRET = env("OKTA_CLIENT_SECRET");
const AGENT_CLIENT_ID = env("OKTA_AGENT_CLIENT_ID", "");
const AGENT_KEY_FILE = env("OKTA_AGENT_KEY_FILE", "");
const AGENT_KEY = env("OKTA_AGENT_KEY", "");
const AUTH0_DOMAIN = env("AUTH0_DOMAIN");
const AUTH0_CLIENT_ID = env("AUTH0_CLIENT_ID");
const AUTH0_CLIENT_SECRET = env("AUTH0_CLIENT_SECRET");
const MCP_URL = env("MCP_URL", "http://localhost:3001/mcp");
const SCOPE = env("SCOPE", "tool:whoami tool:order_pizza");
const PORT = Number(env("PORT", "3002"));
const BROWSER = env("BROWSER_APP", "Google Chrome");
const BROWSER_FLAG = env("BROWSER_PRIVATE_FLAG", "--incognito");
const REDIRECT_URI =`http://localhost:${PORT}/callback`;

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const decode = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url"));

async function post(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${url} -> ${res.status}\n${JSON.stringify(body, null, 2)}`);
  return body;
}

// Authorization code + PKCE login with the Okta Requesting App, returns the ID token.
async function oktaLogin(oidc) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));

  const authorizeUrl = new URL(oidc.authorization_endpoint);
  authorizeUrl.search = new URLSearchParams({
    client_id: OKTA_CLIENT_ID,
    response_type: "code",
    scope: "openid profile email",
    redirect_uri: REDIRECT_URI,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get("error");
      const ok = !error && url.searchParams.get("state") === state;
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/plain" });
      res.end(ok ? "Logged in. You can close this tab." : `Login failed: ${error ?? "state mismatch"}`);
      server.close();
      ok ? resolve(url.searchParams.get("code")) : reject(new Error(error ?? "state mismatch"));
    }).listen(PORT, () => {
      // If login detours (e.g. MFA enrollment) and lands on the Okta dashboard, paste this URL in the same window
      console.log(`Opening the login page. If you end up on the Okta dashboard, open this in the same window:\n${authorizeUrl}\n`);
      // Private window, so an existing Okta session doesn't get reused (macOS, Chrome by default)
      exec(`open -na "${BROWSER}" --args ${BROWSER_FLAG} "${authorizeUrl}"`, (err) => {
        if (err) console.log(`Open this URL in a private window:\n${authorizeUrl}`);
      });
    });
  });

  const tokens = await post(oidc.token_endpoint, {
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    ...(await oktaClientAuth(oidc.token_endpoint)),
  });
  return tokens.id_token;
}

// Private key JWT signed with the AI agent's key (the JWK downloaded from Okta).
async function agentClientAssertion(audience) {
  const file = (AGENT_KEY || (await readFile(AGENT_KEY_FILE, "utf8"))).trim();
  // Okta gives either a JWK (JSON, includes the kid) or a PEM (needs OKTA_AGENT_KEY_ID)
  const jwk = file.startsWith("{") ? JSON.parse(file) : undefined;
  const key = jwk ? createPrivateKey({ key: jwk, format: "jwk" }) : createPrivateKey(file);
  const header = { alg: "RS256", typ: "JWT", kid: jwk?.kid ?? env("OKTA_AGENT_KEY_ID") };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: AGENT_CLIENT_ID,
    sub: AGENT_CLIENT_ID,
    aud: audience,
    iat: now,
    exp: now + 60,
    jti: b64url(randomBytes(16)),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createSign("RSA-SHA256").update(input).sign(key);
  return `${input}.${b64url(signature)}`;
}

// Authenticates to Okta with the agent's private key JWT when a key is set (the client secret
// stops working once the key method is active), otherwise with the client secret.
async function oktaClientAuth(audience) {
  if (AGENT_KEY || AGENT_KEY_FILE) {
    return {
      client_id: AGENT_CLIENT_ID || OKTA_CLIENT_ID,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: await agentClientAssertion(audience),
    };
  }
  return { client_id: OKTA_CLIENT_ID, client_secret: OKTA_CLIENT_SECRET };
}

async function getIdJag(oidc, idToken) {
  const params = {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    requested_token_type: "urn:ietf:params:oauth:token-type:id-jag",
    subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
    subject_token: idToken,
    audience: process.env.ID_JAG_AUDIENCE ?? `https://${AUTH0_DOMAIN}/`,
    scope: SCOPE,
    // Optional, for reproducing clients that also send `resource` in the ID-JAG request
    ...(process.env.ID_JAG_RESOURCE && { resource: process.env.ID_JAG_RESOURCE }),
  };

  Object.assign(params, await oktaClientAuth(oidc.token_endpoint));

  return (await post(oidc.token_endpoint, params)).access_token;
}

async function getAccessToken(idJag) {
  const body = await post(`https://${AUTH0_DOMAIN}/oauth/token`, {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    client_id: AUTH0_CLIENT_ID,
    client_secret: AUTH0_CLIENT_SECRET,
    resource: MCP_URL,
    assertion: idJag,
  });
  return body.access_token;
}

// Minimal MCP streamable HTTP client: initialize, then call whoami.
async function callWhoami(accessToken) {
  let sessionId;
  const rpc = async (message) => {
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
        ...(sessionId && { "mcp-session-id": sessionId }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    sessionId ??= res.headers.get("mcp-session-id") ?? undefined;
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP ${message.method} -> ${res.status}\n${text}`);
    const data = text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? text;
    return data.trim() ? JSON.parse(data) : undefined;
  };

  await rpc({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "xaa-test", version: "0.1.0" },
    },
  });
  await rpc({ method: "notifications/initialized" });
  return rpc({ id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });
}

const step = (title) => console.log(`\n== ${title}`);

const oidc = await (await fetch(`${OKTA_ISSUER}/.well-known/openid-configuration`)).json();

step("1. Okta login");
const idToken = await oktaLogin(oidc);
console.log("ID token claims:", decode(idToken));

step("2. ID-JAG from Okta");
const idJag = await getIdJag(oidc, idToken);
console.log("ID-JAG claims:", decode(idJag));

step("3. Access token from Auth0");
const accessToken = await getAccessToken(idJag);
console.log("Access token claims:", decode(accessToken));
step("4. MCP whoami");
console.log(JSON.stringify(await callWhoami(accessToken), null, 2));
