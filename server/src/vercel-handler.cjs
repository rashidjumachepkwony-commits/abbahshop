const { createApplication } = require('./index.cjs')

let application

module.exports = async function handler(request, response) {
  if (!application) {
    application = createApplication()
      .then(({ app }) => app)
      .catch((error) => {
        application = undefined
        throw error
      })
  }
  const app = await application
  return app(request, response)
}
