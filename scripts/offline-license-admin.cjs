const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { LIFETIME_LICENSE_PRICE_KES, assertPaymentReceived, createLifetimeLicense } = require('../electron/offline-license-issuer.cjs')

const workspaceRoot = path.resolve(__dirname, '..')
const publicKeyPath = path.join(workspaceRoot, 'electron', 'abbah-license-public-key.pem')
const adminDirectory = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'ABBAH SHOP',
  'license-admin',
)
const privateKeyPath = path.join(adminDirectory, 'license-private-key.pem')
const outputDirectory = path.join(os.homedir(), 'Documents', 'ABBAH SHOP Licenses')

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
      reject(new Error('Run this command in an interactive terminal so the private-key passphrase is not echoed.'))
      return
    }
    process.stderr.write(prompt)
    let value = ''
    const onData = (chunk) => {
      const character = chunk.toString('utf8')
      if (character === '\u0003') {
        process.stdin.setRawMode(false)
        process.stdin.removeListener('data', onData)
        reject(new Error('Cancelled.'))
        return
      }
      if (character === '\r' || character === '\n') {
        process.stdin.setRawMode(false)
        process.stdin.removeListener('data', onData)
        process.stdin.pause()
        process.stderr.write('\n')
        resolve(value)
        return
      }
      if (character === '\u007f' || character === '\b') {
        value = value.slice(0, -1)
        return
      }
      if (character >= ' ') value += character
    }
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onData)
  })
}

function readArguments(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    if (!args[index].startsWith('--')) throw new Error(`Unexpected argument: ${args[index]}`)
    const key = args[index].slice(2)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Expected a value for --${key}.`)
    options[key] = value
    index += 1
  }
  return options
}

async function setup() {
  if (fs.existsSync(privateKeyPath) || fs.existsSync(publicKeyPath)) {
    throw new Error('A license signing key already exists. Refusing to replace it because existing licenses depend on that key.')
  }
  const passphrase = await readHidden('Create a passphrase for the offline license signing key (minimum 12 characters): ')
  if (passphrase.length < 12) throw new Error('Use a passphrase with at least 12 characters.')
  const confirmation = await readHidden('Confirm passphrase: ')
  if (confirmation !== passphrase) throw new Error('Passphrases did not match.')

  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase,
    },
  })
  fs.mkdirSync(adminDirectory, { recursive: true })
  fs.mkdirSync(path.dirname(publicKeyPath), { recursive: true })
  fs.writeFileSync(privateKeyPath, privateKey, { mode: 0o600, flag: 'wx' })
  try {
    fs.writeFileSync(publicKeyPath, publicKey, { mode: 0o644, flag: 'wx' })
  } catch (error) {
    fs.rmSync(privateKeyPath, { force: true })
    throw error
  }
  console.log(`Public verification key saved for the app build: ${publicKeyPath}`)
  console.log(`Encrypted private key saved outside the project: ${privateKeyPath}`)
  console.log('Keep a secure offline backup of the private key and its passphrase. Do not send either to merchants.')
  console.log('Rebuild the ABBAH SHOP installer after setup so it includes the public verification key.')
}

async function issue(args) {
  const options = readArguments(args)
  if (options['payment-received'] !== 'yes') {
    throw new Error(`Confirm receipt of KES ${LIFETIME_LICENSE_PRICE_KES.toLocaleString('en-KE')} with --payment-received yes before issuing an activation.`)
  }
  const paymentAmountKes = Number(options['payment-amount-kes'])
  assertPaymentReceived(true, paymentAmountKes)
  const installationId = options['installation-id']
  const merchantName = options.merchant && options.merchant.trim()
  if (!installationId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(installationId)) {
    throw new Error('Supply the installation ID shown in the merchant app using --installation-id.')
  }
  if (!merchantName || merchantName.length > 120) throw new Error('Supply a merchant name of 1 to 120 characters using --merchant.')
  if (!fs.existsSync(privateKeyPath)) throw new Error('No admin signing key found. Run the license setup command first.')
  if (!fs.existsSync(publicKeyPath)) throw new Error('The app public key is missing. Run the license setup command and rebuild the merchant app.')

  const passphrase = await readHidden('Unlock the offline license signing key: ')
  const privateKey = fs.readFileSync(privateKeyPath, 'utf8')
  const license = createLifetimeLicense({
    installationId,
    merchantName,
    privateKeyPem: privateKey,
    publicKeyPem: fs.readFileSync(publicKeyPath, 'utf8'),
    passphrase,
    paymentReceived: true,
    paymentAmountKes,
  })
  const output = options.output ? path.resolve(options.output) : outputDirectory
  fs.mkdirSync(output, { recursive: true })
  const licensePath = path.join(output, `abbah-shop-license-${license.payload.licenseId}.json`)
  fs.writeFileSync(licensePath, `${JSON.stringify(license, null, 2)}\n`, { flag: 'wx' })
  console.log(`Lifetime license created: ${licensePath}`)
  console.log('Send only the license file to the merchant. Never send the private key or passphrase.')
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'setup') return setup()
  if (command === 'issue') return issue(args)
  throw new Error('Usage: node scripts/offline-license-admin.cjs setup | issue --payment-received yes --payment-amount-kes 10000 --installation-id <id> --merchant <name> [--output <folder>]')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
