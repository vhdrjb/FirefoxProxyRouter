## Summary

<!-- Briefly describe what this PR changes and why -->

## Changes Made

- 
- 

## Architecture & Security Checklist

- [ ] **Zero-TUN Guarantee**: Does not introduce `/dev/net/tun`, `NET_ADMIN`, or host routing mutations in `packages/firefox-core`.
- [ ] **SSRF & Origin Stealth**: Preserves private/loopback bogon blocking (`geoip:private`, `127.0.0.0/8`) and `127.0.0.1` loopback isolation.
- [ ] **Verification Passed**:
  - [ ] `npm run typecheck`
  - [ ] `npm test`
  - [ ] `npm run build`
  - [ ] `npm run test:firefox-core` *(if Go core was modified)*
