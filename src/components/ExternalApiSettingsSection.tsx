import * as React from 'react'
import CheckIcon from '@mui/icons-material/Check'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined'
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined'
import {
  Box,
  Button,
  Chip,
  FormControlLabel,
  IconButton,
  InputAdornment,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useCopyFeedback } from '../clipboard'
import type { ExternalAPIDraft, ExternalAPISettings, ExternalAPIStatus } from '../types'
import { DEFAULT_EXTERNAL_API_SETTINGS } from '../types'

type ExternalApiSettingsSectionProps = {
  // value 是已持久化的外部控制配置；旧版数据可能缺失该字段（undefined），按默认值展示。
  value?: ExternalAPISettings
  status: ExternalAPIStatus | null
  disabled?: boolean
  onSave: (draft: ExternalAPIDraft) => Promise<ExternalAPIStatus>
  onGenerateKey: () => Promise<string>
}

const MIN_PORT = 1
const MAX_PORT = 65535
const MIN_KEY_LENGTH = 16
const KEY_COPY_SLOT = 'external-api-key'

function messageOf(error: unknown, fallback: string): string {
  return String((error as { message?: string })?.message || error || fallback)
}

// validPort 判定监听端口是否落在合法 TCP 端口范围内。
function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT
}

// validApiKey 与后端口径一致：去除首尾空白后非空、至少 16 字符且不含任何空白字符。
function validApiKey(apiKey: string): boolean {
  const trimmed = apiKey.trim()
  return trimmed.length >= MIN_KEY_LENGTH && !/\s/.test(trimmed)
}

// statusBadge 依据运行状态给出徽标文案与色调：错误 > 运行中 > 未启用。
function statusBadge(status: ExternalAPIStatus | null): { label: string; color: 'success' | 'default' | 'error' } {
  if (!status) return { label: '状态未知', color: 'default' }
  if (status.error) return { label: status.error, color: 'error' }
  if (status.running) return { label: `运行中 · http://127.0.0.1:${status.port}`, color: 'success' }
  return { label: '未启用', color: 'default' }
}

// ExternalApiSettingsSection 是设置弹窗里的「外部控制访问」区块：
// 启用开关、运行状态徽标、监听端口与访问 Key 的编辑，以及独立的保存入口。
// 表单初值取自已持久化的设置；「生成 Key」只填入输入框，点击保存后才落盘生效。
export function ExternalApiSettingsSection({
  value,
  status,
  disabled = false,
  onSave,
  onGenerateKey,
}: ExternalApiSettingsSectionProps) {
  const persisted = value ?? DEFAULT_EXTERNAL_API_SETTINGS
  const [enabled, setEnabled] = React.useState(persisted.enabled)
  const [port, setPort] = React.useState(String(persisted.port || DEFAULT_EXTERNAL_API_SETTINGS.port))
  const [apiKey, setApiKey] = React.useState(persisted.apiKey)
  const [showKey, setShowKey] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const { copiedKey, copy } = useCopyFeedback()
  // lastSynced 记录上一次采纳的服务端值，用于区分「服务端变化」与「用户编辑」。
  const lastSyncedRef = React.useRef({
    enabled: persisted.enabled,
    port: String(persisted.port || DEFAULT_EXTERNAL_API_SETTINGS.port),
    apiKey: persisted.apiKey,
  })

  // 持久化设置变化（保存成功或外部刷新）时，未编辑过的表单回到服务端事实；
  // 已有未保存编辑（例如刚生成的 Key）时保留草稿，避免后台刷新悄悄清空。
  React.useEffect(() => {
    const last = lastSyncedRef.current
    const next = {
      enabled: persisted.enabled,
      port: String(persisted.port || DEFAULT_EXTERNAL_API_SETTINGS.port),
      apiKey: persisted.apiKey,
    }
    if (last.enabled === next.enabled && last.port === next.port && last.apiKey === next.apiKey) return
    const pristine = enabled === last.enabled && port === last.port && apiKey === last.apiKey
    lastSyncedRef.current = next
    if (!pristine) return
    setEnabled(next.enabled)
    setPort(next.port)
    setApiKey(next.apiKey)
  }, [persisted.enabled, persisted.port, persisted.apiKey, enabled, port, apiKey])

  const portNumber = Number(port)
  // 端口始终要求显式合法值（空输入解析为 0，同样视为非法），不静默回退默认端口。
  const portInvalid = !validPort(portNumber)
  const keyInvalid = enabled && !validApiKey(apiKey)
  const canSave = !disabled && !saving && !portInvalid && !keyInvalid

  const save = React.useCallback(async () => {
    if (!canSave) return
    setError(null)
    setNotice(null)
    setSaving(true)
    try {
      const nextApiKey = apiKey.trim()
      const nextStatus = await onSave({ enabled, port: portNumber, apiKey: nextApiKey })
      // 落盘的 Key 已去空白，输入框同步为服务端事实。
      setApiKey(nextApiKey)
      setNotice(nextStatus.running
        ? `外部控制访问已开启：http://127.0.0.1:${nextStatus.port}`
        : '外部控制设置已保存')
    } catch (e) {
      setError(messageOf(e, '保存外部控制设置失败'))
    } finally {
      setSaving(false)
    }
  }, [canSave, enabled, portNumber, apiKey, onSave])

  const generateKey = React.useCallback(async () => {
    setError(null)
    setNotice(null)
    try {
      setApiKey(await onGenerateKey())
      setShowKey(true)
      setNotice('已生成新 Key，请点击保存生效')
    } catch (e) {
      setError(messageOf(e, '生成 API Key 失败'))
    }
  }, [onGenerateKey])

  const badge = statusBadge(status)

  return (
    <>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <Typography className="cr-section-title" component="h3">外部控制访问</Typography>
        <Chip
          size="small"
          color={badge.color}
          label={badge.label}
          sx={{
            maxWidth: '100%',
            height: 'auto',
            py: 0.25,
            '& .MuiChip-label': { whiteSpace: 'normal', overflowWrap: 'anywhere', py: 0.25 },
          }}
        />
      </Box>
      <Typography color="text.secondary" sx={{ fontSize: 12 }}>
        仅绑定本机 127.0.0.1，仅开放仓库、命令、收藏夹与快捷运行配置的管理接口，不提供任何命令运行接口。
      </Typography>
      <FormControlLabel
        control={<Switch checked={enabled} disabled={disabled || saving} onChange={event => setEnabled(event.target.checked)} />}
        label="启用外部控制访问"
        sx={{ alignSelf: 'flex-start' }}
      />
      <TextField
        type="number"
        label="监听端口"
        value={port}
        disabled={disabled || saving}
        error={portInvalid}
        helperText={portInvalid
          ? `端口必须在 ${MIN_PORT}-${MAX_PORT} 之间`
          : `默认端口 ${DEFAULT_EXTERNAL_API_SETTINGS.port}，仅监听本机回环地址`}
        onChange={event => setPort(event.target.value)}
        slotProps={{ htmlInput: { min: MIN_PORT, max: MAX_PORT } }}
        fullWidth
      />
      <TextField
        label="访问 Key"
        type={showKey ? 'text' : 'password'}
        value={apiKey}
        disabled={disabled || saving}
        error={keyInvalid}
        helperText={keyInvalid
          ? `启用时 Key 不能为空、至少 ${MIN_KEY_LENGTH} 个字符且不含空白`
          : '外部 CLI 通过 Bearer Token 或 X-API-Key 头携带此 Key'}
        onChange={event => setApiKey(event.target.value)}
        autoComplete="off"
        slotProps={{
          input: {
            endAdornment: (
              <InputAdornment position="end">
                <Tooltip title={copiedKey === KEY_COPY_SLOT ? '已复制' : '复制 Key'}>
                  <span>
                    <IconButton
                      size="small"
                      aria-label="复制访问 Key"
                      disabled={disabled || saving || apiKey === ''}
                      onClick={() => void copy(KEY_COPY_SLOT, apiKey)}
                    >
                      {copiedKey === KEY_COPY_SLOT ? <CheckIcon fontSize="small" color="success" /> : <ContentCopyIcon fontSize="small" />}
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title={showKey ? '隐藏 Key' : '显示 Key'}>
                  <span>
                    <IconButton
                      size="small"
                      aria-label={showKey ? '隐藏 Key' : '显示 Key'}
                      disabled={disabled || saving}
                      onClick={() => setShowKey(current => !current)}
                    >
                      {showKey ? <VisibilityOffOutlinedIcon fontSize="small" /> : <VisibilityOutlinedIcon fontSize="small" />}
                    </IconButton>
                  </span>
                </Tooltip>
              </InputAdornment>
            ),
          },
        }}
        fullWidth
      />
      <Box className="cr-form-actions" sx={{ justifyContent: 'flex-start' }}>
        <Button variant="contained" disabled={!canSave} onClick={() => void save()}>
          {saving ? '保存中' : '保存外部控制设置'}
        </Button>
        <Button disabled={disabled || saving} onClick={() => void generateKey()}>生成 Key</Button>
      </Box>
      {error ? <Box component="p" sx={{ margin: 0, color: 'error.main', fontSize: 12 }}>{error}</Box> : null}
      {notice ? <Chip color="success" size="small" label={notice} sx={{ justifySelf: 'start', maxWidth: '100%' }} /> : null}
    </>
  )
}
