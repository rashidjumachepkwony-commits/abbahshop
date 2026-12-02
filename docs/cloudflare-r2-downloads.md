# Publish Windows installer downloads

## GitHub Releases (recommended; no Cloudflare billing)

The installer is attached to each public GitHub Release. For version `1.0.0`, the download link is:

`https://github.com/rashidjumachepkwony-commits/abbahshop/releases/download/v1.0.0/ABBAH%20SHOP%20Setup%201.0.0.exe`

The `.github/workflows/release-windows.yml` workflow builds the Windows installer and attaches it to the GitHub Release when a published release tag matches the app version (for example, `v1.0.0`). No Cloudflare subscription, bucket, or API token is required.

## Optional Cloudflare R2 mirror

The existing Cloudflare Worker at `abbahshop.rashidjumachepkwony.workers.dev` is the shop storefront; this setup leaves it unchanged. If you later want a separate R2-hosted download domain, the workflow uploads an additional copy when both GitHub Actions secrets are configured:

- `CLOUDFLARE_API_TOKEN`: a Cloudflare API token with **Workers R2 Storage: Edit** permission.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account ID.

R2 requires activation and may incur usage-based charges. Without these secrets, releases still build and attach the installer to GitHub normally.

To enable the R2 mirror later:

1. Create an R2 bucket named `abbah-shop-downloads`.
2. Connect `downloads.abbahshop.startechafrica.co.ke` under the bucket's **Settings > Custom Domains**. Public R2 buckets make uploaded objects world-readable; only use it for public downloads.
3. Add both values above under the repository's **Settings > Secrets and variables > Actions**. Never commit or share the API token.
4. Publish a matching GitHub Release. The versioned R2 URL will be `https://downloads.abbahshop.startechafrica.co.ke/ABBAH-SHOP-Setup-1.0.0.exe`.
