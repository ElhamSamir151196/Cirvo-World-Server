import { HttpWorldApi } from './api.js'
import { loadConfig } from './config.js'
import { startWorldServer } from './server.js'

const config = loadConfig()
const server = await startWorldServer({ config, api: new HttpWorldApi(config.apiUrl, config.serviceKey) })
console.log(`Cirvo world server listening on ws://localhost:${server.port} (API ${config.apiUrl})`)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log(`${signal}: closing connections and sending pending presence…`)
    void server.close().then(() => process.exit(0))
  })
}
