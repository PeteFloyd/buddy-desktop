# Buddy account

English | [中文](README.zh.md)

This Host service authenticates with the Buddy gateway and stores the ordinary origin-bound grant through the credentials service. Password sign-in and company SSO publish the same credential-free account state. Model providers receive revocable request headers through `resolveRequestCredential`; tokens never enter account UI state.

## Configuration

Set `authOrigin` to the gateway origin, or leave it empty to read `BUDDY_AUTH_ORIGIN`. HTTPS is accepted everywhere; HTTP is restricted to loopback and private LAN IPs. `requestTimeoutMs` bounds gateway requests and defaults to 10000 milliseconds.

## Desktop direct SSO

`startDesktopSso` registers the main process’s local authorization state at `/api/auth/sso/desktop-direct/start`; its input contains only `authorizeUrl` and `expiresAt`. `completeDesktopSso` sends the opaque attempt proof, original state and `BuddyDesktopSsoIdentity` (`uid`, `loginname`, `displayName`) to the matching direct endpoint. The Host receives no company token, authorization code or client secret. The independently configured gateway must explicitly permit this internal test mode, which temporarily trusts the client-provided identity. It is not company signature verification.

Normal and direct attempts cannot be completed through one another’s API. Both share cancellation, expiry, lifecycle epochs and serialized grant storage. A cancelled or superseded response cannot replace a later password or SSO grant, and its issued session is revoked through the existing cancellation endpoint. A restored grant retains the same gateway origin and user ID.

The Electron private-file configuration and diagnostic file are documented in the [Desktop reference](../../../apps/desktop/README.md#application-overview).

## Model Experience

None. Authentication does not add model messages, Session events or tool output.

#### KV Cache effect

No model prompt prefix changes.

## Known Limitations and Deferred Work

Direct identity submission is for explicitly enabled internal testing. General distribution requires company-verifiable identity credentials. HQ employee association is independent of this account lifecycle.
