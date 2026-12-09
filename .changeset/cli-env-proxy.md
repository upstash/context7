---
"ctx7": patch
---

Send CLI requests through the proxy in `HTTPS_PROXY` or `HTTP_PROXY`, and honor `NO_PROXY`. Login, setup and documentation commands now work behind a corporate proxy on every supported Node version. Loopback hosts always connect directly; if you use `--base-url` with an internal deployment that your proxy cannot reach, add its host to `NO_PROXY`.
