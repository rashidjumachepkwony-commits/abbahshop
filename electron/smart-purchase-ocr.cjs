'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createWorker } = require('tesseract.js')

let workerPromise
let activeProgressHandler
let queue = Promise.resolve()

function createLocalWorker(cachePath) {
  const modelPath = path.join(path.dirname(require.resolve('@tesseract.js-data/eng')), '4.0.0_best_int')
  const corePath = path.dirname(require.resolve('tesseract.js-core'))
  if (!fs.existsSync(path.join(modelPath, 'eng.traineddata.gz'))) {
    throw new Error('The bundled English OCR model is missing.')
  }
  if (!fs.existsSync(path.join(corePath, 'tesseract-core-simd-lstm.wasm.js'))) {
    throw new Error('The bundled OCR engine is missing.')
  }
  return createWorker('eng', 1, {
    corePath,
    langPath: modelPath,
    cachePath,
    gzip: true,
    logger: (message) => {
      if (activeProgressHandler && Number.isFinite(message.progress)) {
        activeProgressHandler({ status: String(message.status || 'Recognizing text'), progress: message.progress })
      }
    },
  })
}

function recognizeReceiptPage(imageData, cachePath, progressHandler) {
  const image = Buffer.from(imageData || [])
  if (image.length === 0 || image.length > 12 * 1024 * 1024) {
    return Promise.reject(new Error('Receipt page images must be smaller than 12 MB.'))
  }
  const png = image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const jpeg = image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff
  if (!png && !jpeg) return Promise.reject(new Error('OCR accepts only validated PNG or JPG page images.'))

  const task = queue.then(async () => {
    activeProgressHandler = progressHandler
    try {
      if (!workerPromise) {
        workerPromise = createLocalWorker(cachePath).catch((error) => {
          workerPromise = undefined
          throw error
        })
      }
      const worker = await workerPromise
      const result = await worker.recognize(image)
      return { text: result.data.text, confidence: result.data.confidence }
    } finally {
      activeProgressHandler = undefined
    }
  })
  queue = task.catch(() => {})
  return task
}

module.exports = { recognizeReceiptPage }
