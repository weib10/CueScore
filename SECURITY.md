# Security policy

## Supported version

Security fixes target the latest source on the default branch. There is no hosted CueScore service and no long-term support promise for older portable builds.

## Deployment boundary

CueScore serves private score files from a Windows PC to browsers on a trusted private LAN or through authenticated, direct Tailscale connections. The Windows PC itself is authorized through loopback. Other LAN devices must enter a six-digit startup code once; the server then stores a long-lived, HttpOnly, SameSite cookie in that browser.

Direct Tailscale clients skip pairing only when the locally installed Tailscale CLI confirms a running daemon, the accepted socket's destination matches this Windows PC's Tailscale IP, and `whois` identifies the source as an authorized, unexpired node with that exact address. Membership in `100.64.0.0/10` or `fd7a:115c:a1e0::/48` alone never grants access. Verification is repeated for each request without an authorization cache. Missing CLI support, timeouts, invalid responses, logged-out state, and unknown peers deny access; unverified Tailscale addresses cannot fall back to LAN pairing cookies.

Tailscale ACLs/grants must allow only users/devices trusted to read **and manage** the library to reach the player port. Authorized tailnet clients receive the same library permissions as paired LAN devices, including imports, deletion, and shutdown, but are not reported as the local Windows PC and do not receive its LAN pairing code. The server does not change your tailnet policy or install/login to Tailscale.

The Windows service uses the installed Program Files Tailscale CLI, which communicates with the Windows system service. No Unix socket, per-user Apple application or copied credentials are used. Keep the Windows account that runs CueScore logged in; stopping that session also stops the player.

This pairing is a household-LAN safeguard, not internet-grade authentication. Traffic is plain HTTP because the app is designed for a private local network. Do not:

- expose port 3000 through router port forwarding;
- publish it through Tailscale Funnel, a public tunnel, reverse proxy, or public hostname;
- run it on a hotel, school, office, or other untrusted shared network;
- reuse the runtime's `access-control.json` outside its original private installation.

The health endpoint reveals service status but not the library. Song listings, score files, imports, edits, deletion, practice status updates, YouTube settings, and shutdown require authorization.

The server also rejects public `Host` values and cross-origin browser requests to reduce DNS-rebinding and CSRF exposure. Private IPs, `localhost`, and mDNS `.local` names remain supported for household bookmarks. Verified direct Tailscale requests additionally accept this Windows PC's exact Tailscale IPs and full MagicDNS name returned by the local daemon; arbitrary `.ts.net` hosts are not trusted. Forwarding and Tailscale identity headers supplied by clients never confer access. Tailscale Serve/Funnel and other reverse proxies are not supported by this integration; use the direct tailnet address with the player port.

## Reporting a vulnerability

Use the repository host's private security-advisory channel when available. Otherwise contact the maintainer privately before opening a public issue. Include reproduction steps and affected source revision, but never attach a real score, runtime library, cookie, pairing token, API key, or personal network address.
