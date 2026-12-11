import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

const DEV_BRIDGE_PATH = '/__command_runner_dev_endpoint'

// createDevBridgePlugin 为浏览器开发快检提供只读后台端点：
// 仅在 COMMAND_RUNNER_DEV_BACKEND_URL 与 COMMAND_RUNNER_DEV_BACKEND_TOKEN 同时存在时注册，
// 正式构建不包含该插件，普通开发服务器行为保持不变。
function createDevBridgePlugin(backendUrl: string, backendToken: string, dataDir: string): Plugin {
  return {
    name: 'command-runner-dev-bridge',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.url || '').split('?')[0] !== DEV_BRIDGE_PATH) {
          next()
          return
        }
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ url: backendUrl, token: backendToken, dataDir }))
      })
    },
  }
}

const devBridgeUrl = String(process.env.COMMAND_RUNNER_DEV_BACKEND_URL || '').trim()
const devBridgeToken = String(process.env.COMMAND_RUNNER_DEV_BACKEND_TOKEN || '').trim()
const devBridgeDataDir = String(process.env.COMMAND_RUNNER_DEV_DATA_DIR || '').trim()
const devBridgePlugins = devBridgeUrl && devBridgeToken
  ? [createDevBridgePlugin(devBridgeUrl, devBridgeToken, devBridgeDataDir)]
  : []

export default defineConfig({
  clearScreen: false,
  plugins: [react(), ...devBridgePlugins],
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1441。
    port: devServerPort(),
    strictPort: true,
    watch: {
      // 构建产物与原生源码不参与前端热更新扫描，避免拖慢首屏加载。
      ignored: ['**/src-tauri/**', '**/backend-go/**', '**/dist/**', '**/dist-app/**', '**/.tmp/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
