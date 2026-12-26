const form = document.getElementById('issue-form')
const statusMessage = document.getElementById('key-status')
const issueButton = document.getElementById('issue-button')
const errorMessage = document.getElementById('error')
const successMessage = document.getElementById('success')
const passphraseInput = document.getElementById('passphrase')
const installationIdInput = document.getElementById('installation-id')
const merchantNameInput = document.getElementById('merchant-name')
const paymentReceivedInput = document.getElementById('payment-received')

window.licenseAdmin.getStatus().then((status) => {
  if (status.signingKeyAvailable) {
    statusMessage.textContent = 'Signing key found on this computer. Issue only authorized activations.'
    statusMessage.classList.add('ready')
    issueButton.disabled = false
  } else {
    statusMessage.textContent = `Signing key not found. Set it up on this administrator computer first. Expected encrypted key: ${status.expectedPrivateKeyPath}`
    statusMessage.classList.add('missing')
  }
}).catch((error) => {
  statusMessage.textContent = error instanceof Error ? error.message : 'Unable to check administrator keys.'
  statusMessage.classList.add('missing')
})

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  errorMessage.hidden = true
  successMessage.hidden = true
  const passphrase = passphraseInput.value
  passphraseInput.value = ''
  issueButton.disabled = true
  issueButton.textContent = 'Signing activation…'
  try {
    const result = await window.licenseAdmin.issue({
      installationId: installationIdInput.value.trim(),
      merchantName: merchantNameInput.value.trim(),
      paymentReceived: paymentReceivedInput.checked,
      paymentAmountKes: 10000,
      passphrase,
    })
    if (!result.canceled) {
      successMessage.textContent = `Offline license file: ${result.filePath}. Send it only if online activation is unavailable. Online activation code (valid until ${new Date(result.activationExpiresAt).toLocaleString()}): ${result.activationCode}. Cloud business: ${result.businessName} (${result.businessCode}). Desktop cloud setup code (valid until ${new Date(result.setupCodeExpiresAt).toLocaleString()}): ${result.desktopSetupCode}. Share activation and setup codes privately with ${result.merchantName}; each code is one-time use.`
      successMessage.hidden = false
      form.reset()
    }
  } catch (error) {
    errorMessage.textContent = error instanceof Error ? error.message : 'Could not issue the activation file.'
    errorMessage.hidden = false
  } finally {
    issueButton.disabled = false
    issueButton.textContent = 'Issue lifetime activation'
    passphraseInput.value = ''
  }
})
