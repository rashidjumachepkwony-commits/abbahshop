const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { Store } = require('../electron/store.cjs')
const { baseProductName, refreshSampleCatalogueImages } = require('../electron/catalogue-images.cjs')

test('normalizes generated sample names to searchable base product names', () => {
  assert.equal(baseProductName('Sample Baby Lotion - 250 g'), 'Baby Lotion')
  assert.equal(baseProductName('Sample Vegetable Juice - Model 100'), 'Vegetable Juice')
  assert.equal(baseProductName('Sample Chicken Fillet - 1 kg'), 'Chicken Fillet')
})

test('stores representative source data for every matched temporary catalogue template', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'abbah-catalogue-images-'))
  const store = new Store(path.join(directory, 'shop.sqlite'))
  t.after(() => {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 26)

  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    if (String(url).includes('api.php')) {
      return {
        ok: true,
        json: async () => ({
          query: {
            pages: [{
              title: 'File:Representative.jpg',
              imageinfo: [{
                thumburl: 'https://images.example.test/representative.jpg',
                mime: 'image/jpeg',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Representative.jpg',
                extmetadata: {
                  LicenseShortName: { value: 'CC0 1.0' },
                  LicenseUrl: { value: 'https://creativecommons.org/publicdomain/zero/1.0/' },
                  Artist: { value: 'Test Photographer' },
                },
              }],
            }],
          },
        }),
      }
    }
    return {
      ok: true,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => new Uint8Array(512).fill(255).buffer,
    }
  }

  const result = await refreshSampleCatalogueImages(store, { fetchImpl, limit: 2, delayMs: 0 })
  assert.equal(result.searched, 2)
  assert.equal(result.matchedUniqueNames, 2)
  assert.equal(calls >= 4, true)
  const wikimediaRows = store.db.prepare(`
    SELECT COUNT(*) AS count,
           SUM(CASE WHEN image_kind='wikimedia' THEN 1 ELSE 0 END) AS wikimediaCount
    FROM supermarket_sample_product_images
  `).get()
  assert.equal(wikimediaRows.wikimediaCount > 0, true)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM supermarket_sample_product_images WHERE source_url IS NOT NULL').get().count > 0, true)
})
