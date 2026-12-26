# ABBAH SHOP offline licensing

The desktop app offers a 14-day trial followed by read-only access unless a signed lifetime activation is imported. Lifetime activation keys are unique to ABBAH SHOP and are not compatible with RITCHI.

## Set up the administrator signing key

Run this once from an interactive terminal on the administrator computer:

```powershell
npm run license:setup
```

The command prompts for a passphrase without echoing it, writes the public verification key to `electron/abbah-license-public-key.pem`, and keeps the encrypted private key outside the project at `%APPDATA%\ABBAH SHOP\license-admin\license-private-key.pem`. Keep an offline backup of the private key and passphrase. Never package or share the private key.

Rebuild the merchant installer after setup so it contains the public key:

```powershell
npm run dist:installer
npm run dist:license-admin
```

Install the separate License Admin app on the administrator computer. To issue an activation, enter the installation ID shown in the merchant app, the business name, and the signing-key passphrase. Only send the generated activation JSON to that merchant.

Before the issuer creates a license, the administrator must confirm that the customer paid **KES 10,000/=**. The issuer enforces that exact amount and requires payment-received confirmation. Since licensing is offline, it cannot independently verify an external payment; check your payment records before confirming. The terminal workflow requires both explicit flags. Choose an output folder outside the repository so the activation file stays local:

```powershell
npm run license:issue -- --payment-received yes --payment-amount-kes 10000 --installation-id <installation-id> --merchant "<business name>" --output "<local folder outside the repository>"
```

Key setup refuses to replace an existing key. Back up the private key and passphrase before changing computers; existing activations depend on the matching public key. The separate Startech Africa Technologies - ABBAH License Admin installer uses its own app identity and install location; installing or removing it does not replace the ABBAH SHOP app.

## Import a lifetime activation

In ABBAH SHOP, choose **Import lifetime activation file** on the sign-in screen, or **Import activation** from the read-only banner while signed in. Select the activation JSON file and wait for the app to confirm it is licensed. The file is bound to the installation ID in its signed payload; the app rejects activations for a different installation. The existing 14-day trial and recovery/backup access remain available.

The merchant installer is written to the versioned `release-<version>` folder. The separate License Admin installer is written to `release-license-admin`. Each installer launches its own app after installation. Existing release folders are left untouched.
