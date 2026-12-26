const fs = require('node:fs')
const path = require('node:path')

const USER_AGENT = 'ABBAH-SHOP/1.0 (offline-supermarket-catalogue)'

function stripHtml(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
}

function baseProductName(name) {
  return String(name || '')
    .replace(/^Sample\s+/i, '')
    .replace(/\s+-\s+(100 g|250 g|500 g|1 kg|1 litre|Pack)$/i, '')
    .replace(/\s+-\s+Model\s+\d+$/i, '')
    .replace(/^\s+|\s+$/g, '')
}

async function findCommonsImage(query, fetchImpl = fetch) {
  const params = new URLSearchParams({
    action: 'query',
    generator: 'search',
    gsrsearch: query,
    gsrnamespace: '6',
    gsrlimit: '12',
    prop: 'imageinfo',
    iiprop: 'url|mime|extmetadata',
    iiurlwidth: '480',
    format: 'json',
  })
  const response = await fetchImpl(`https://commons.wikimedia.org/w/api.php?${params}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error(`Wikimedia search failed (${response.status}).`)
  const body = await response.json()
  const pages = body?.query?.pages ? Object.values(body.query.pages) : []
  for (const page of pages) {
    const info = page.imageinfo?.[0]
    if (!info?.thumburl || !/^image\/(jpeg|png|webp)$/.test(info.mime || '')) continue
    const metadata = info.extmetadata || {}
    const licenseName = stripHtml(metadata.LicenseShortName?.value || metadata.UsageTerms?.value || '')
    if (!licenseName) continue
    const copyrightStatus = stripHtml(metadata.Copyrighted?.value || '')
    if (copyrightStatus.toLowerCase() === 'true') {
      if (!/^Public Domain$/i.test(licenseName) && !/^CC0/i.test(licenseName) && !/^Creative Commons/i.test(licenseName)) continue
    }
    return {
      sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title)}`,
      thumbUrl: info.thumburl,
      licenseName,
      licenseUrl: stripHtml(metadata.LicenseUrl?.value || ''),
      artist: stripHtml(metadata.Artist?.value || 'Wikimedia Commons contributor'),
    }
  }
  return null
}

async function findOpenverseImage(query, fetchImpl = fetch) {
  const params = new URLSearchParams({
    q: query,
    page_size: '8',
    license: 'cc0,pdm,by,by-sa',
  })
  const response = await fetchImpl(`https://api.openverse.org/v1/images/?${params}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error(`Openverse search failed (${response.status}).`)
  const body = await response.json()
  for (const image of body?.results || []) {
    const thumbnail = image.thumbnail || image.url
    if (!thumbnail) continue
    const licenseName = String(image.license || '').toUpperCase()
    const licenseUrl = image.license_url || ''
    const sourceUrl = image.foreign_landing_url || image.url || ''
    if (!sourceUrl || !licenseName) continue
    return {
      sourceUrl,
      thumbUrl: thumbnail,
      licenseName: licenseName === 'PDM' ? 'Public Domain' : licenseName,
      licenseUrl,
      artist: String(image.creator || 'Openverse contributor'),
    }
  }
  return null
}

async function downloadDataUri(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`Image download failed (${response.status}).`)
  const contentType = response.headers?.get?.('content-type') || ''
  if (!/^image\/(jpeg|png|webp)/.test(contentType)) throw new Error('Downloaded resource is not an image.')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length < 256 || buffer.length > 2_000_000) throw new Error('Downloaded image is empty or too large.')
  const mime = contentType.split(';')[0]
  return `data:${mime};base64,${buffer.toString('base64')}`
}

async function refreshSampleCatalogueImages(store, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const delayMs = Number.isSafeInteger(options.delayMs) && options.delayMs >= 0 ? options.delayMs : 180
  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : null
  const samples = store.db.prepare(`
    SELECT id,name,department,category,source_sku
    FROM supermarket_sample_products
    ORDER BY source_sku
  `).all()
  const uniqueNames = Array.from(new Set(samples.map((sample) => baseProductName(sample.name))))
  const names = limit ? uniqueNames.slice(0, limit) : uniqueNames
  const mapping = new Map()

  const concurrency = 8
  for (let start = 0; start < names.length; start += concurrency) {
    const batch = names.slice(start, start + concurrency)
    await Promise.all(batch.map(async (name) => {
      try {
        let found = await findCommonsImage(name, fetchImpl)
        if (!found) found = await findOpenverseImage(name, fetchImpl)
        if (!found) {
          const representative = samples.find((sample) => baseProductName(sample.name) === name)
          const fallbackName = representative?.category || representative?.department
          if (fallbackName) {
            found = await findCommonsImage(fallbackName, fetchImpl)
            if (!found) found = await findOpenverseImage(fallbackName, fetchImpl)
          }
        }
        if (!found) return
        const dataUri = await downloadDataUri(found.thumbUrl, fetchImpl)
        mapping.set(name, { ...found, dataUri })
      } catch (error) {
        // Keep the existing generated illustration if a lookup or download fails.
        void error
      }
    }))
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
  }

  const updateSource = store.db.prepare(`
    UPDATE supermarket_sample_product_images
    SET source_url=?, license_name=?, license_url=?, attribution=?, image_data=?, image_kind='wikimedia'
    WHERE sample_product_id=?
  `)
  const insertSource = store.db.prepare(`
    INSERT OR REPLACE INTO supermarket_sample_product_images
      (sample_product_id,image_data,image_kind,source_url,license_name,license_url,attribution,created_at)
    VALUES (?, ?, 'wikimedia', ?, ?, ?, ?, ?)
  `)
  let matched = 0
  let created = 0
  const now = new Date().toISOString()
  store.transaction(() => {
    for (const sample of samples) {
      const baseName = baseProductName(sample.name)
      const image = mapping.get(baseName)
      if (!image) continue
      const existing = store.db.prepare('SELECT 1 FROM supermarket_sample_product_images WHERE sample_product_id=?').get(sample.id)
      if (existing) {
        updateSource.run(image.sourceUrl, image.licenseName, image.licenseUrl, image.artist, image.dataUri, sample.id)
        matched += 1
      } else {
        insertSource.run(sample.id, image.dataUri, image.sourceUrl, image.licenseName, image.licenseUrl, image.artist, now)
        created += 1
      }
    }
  })
  return {
    uniqueNames: uniqueNames.length,
    searched: names.length,
    matchedUniqueNames: mapping.size,
    updatedTemplates: matched,
    createdTemplates: created,
  }
}

module.exports = {
  baseProductName,
  findCommonsImage,
  findOpenverseImage,
  downloadDataUri,
  refreshSampleCatalogueImages,
}
