# Publish Windows installers through Cloudflare

The existing Cloudflare Worker at `abbahshop.rashidjumachepkwony.workers.dev` is the shop storefront. Keep it unchanged. The Windows POS installer is distributed separately from an R2 bucket at:

`https://downloads.abbahshop.startechafrica.co.ke/ABBAH-SHOP-Setup-<version>.exe`

## One-time Cloudflare setup

1. In the Cloudflare dashboard, create an R2 bucket named `abbah-shop-downloads`.
2. Open that bucket's **Settings** and add `downloads.abbahshop.startechafrica.co.ke` under **Custom Domains**. The parent zone must be active in the same Cloudflare account. This enables public access to objects in this bucket through that hostname; only put public installer files in it.
3. Create a Cloudflare API token with **Workers R2 Storage: Edit** permission. Restrict it to the account and bucket as narrowly as Cloudflare allows.
4. Copy the Cloudflare account ID from the dashboard. Do not put either value in source code.

## One-time GitHub setup

In the repository's **Settings > Secrets and variables > Actions**, add:

- `CLOUDFLARE_API_TOKEN`: the Cloudflare API token.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account ID.

Never commit these values or send them in chat.

## Publish a release

The `.github/workflows/release-windows.yml` workflow runs when a GitHub Release is published. It builds the Windows installer, attaches it to the GitHub Release, and uploads a versioned copy to R2. Release tags must match the package version, for example `v1.0.0` for version `1.0.0` in `package.json`.

The R2 download URL for that release will be:

`https://downloads.abbahshop.startechafrica.co.ke/ABBAH-SHOP-Setup-1.0.0.exe`

The first release needs to be published after the bucket, custom domain, and GitHub Actions secrets are configured.
