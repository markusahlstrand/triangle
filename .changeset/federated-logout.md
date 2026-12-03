---
"triangle": patch
---

Signing out now ends the session at the auth server too. The account menu's "Sign out" goes to `/api/auth/logout?federated`, so the auth server's own session is ended as well. Before, only Triangle's cookie was cleared, and the next "Sign in" quietly logged the same person back in.
