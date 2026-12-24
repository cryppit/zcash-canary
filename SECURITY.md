# Security

## If the canary flags a key

A flagged key means a real wallet signed something that breaks a ZIP 274 signer rule. That is a security finding for
the wallet that made the signature, so:

1. We rerun the canary locally to get the key, the transactions and the positions (the public page never shows them).
2. We identify the wallet and report it privately, through its security contact or GitHub private vulnerability
   reporting.
3. We post on the Zcash forum thread (https://forum.zcashcommunity.com/t/60424) once the wallet has had a chance to
   warn its users, or straight away if funds are clearly at risk and the wallet can't be reached.

The data is public chain data: anyone running this code sees the same thing. Not naming the key here only avoids
pointing at it before the wallet knows.

## Reporting a problem with the canary itself

Use GitHub private vulnerability reporting on this repository. Please don't open a public issue for a way to make the
canary miss a bad signature.
