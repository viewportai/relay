# Security policy

`@viewportai/relay` routes end-to-end encrypted Viewport daemon channels between daemons and viewers without seeing their contents (see [the wire protocol](docs/reference/wire-protocol.mdx), section 6). We treat flaws in hub registration (the X25519 proof and its origin binding), token admission, connection routing and isolation between hubs, limits, and anything that lets the relay read, alter undetected, or hijack a channel as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/relay](https://github.com/viewportai/relay/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release; until the first release, on `main`.
The hosted-era relay protocol that predates wire v1 (earlier history in this repo) is not supported.

## Scope

In scope: this package (registration, admission, routing, limits, the HTTP endpoints) and the relay side of the wire protocol. Out of scope for v1, by design: hiding metadata from the relay operator (hub ids, client IPs, connection counts, sizes, timing, the daemon `name` sent at registration, up to 128 characters, and the reason text on a daemon's channel close, passed to the viewer in plain text), and denial of service by a malicious relay operator. The daemon has its own repository and policy.
