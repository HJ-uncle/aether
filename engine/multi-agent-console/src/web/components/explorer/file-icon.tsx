import React from 'react'
import {
  CodeOutlined,
  FileExcelOutlined,
  FileImageOutlined,
  FileMarkdownOutlined,
  FileOutlined,
  FilePdfOutlined,
  FilePptOutlined,
  FileTextOutlined,
  FileWordOutlined,
  FileZipOutlined,
  FolderOpenOutlined,
  FolderOutlined,
} from '@ant-design/icons'

const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
  'py', 'go', 'rs', 'java', 'kt', 'cs', 'c', 'cc', 'cpp', 'h', 'hpp',
  'rb', 'php', 'swift', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'html', 'htm', 'css', 'scss', 'less', 'svg', 'xml', 'sql',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini',
])
const TEXT_EXTS = new Set(['txt', 'log', 'csv', 'tsv', 'env', 'conf', 'cfg'])
const MD_EXTS = new Set(['md', 'mdx', 'markdown'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico'])
const WORD_EXTS = new Set(['doc', 'docx', 'rtf'])
const EXCEL_EXTS = new Set(['xls', 'xlsx', 'xlsm', 'ods'])
const PPT_EXTS = new Set(['ppt', 'pptx', 'odp'])
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'zst'])

const ICON_STYLE: React.CSSProperties = {
  fontSize: 14,
  width: 16,
  height: 16,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
}

export function renderNodeIcon(name: string, isDir: boolean, expanded = false): React.ReactNode {
  if (isDir) {
    return expanded
      ? <FolderOpenOutlined style={{ ...ICON_STYLE, color: '#dcb67a' }} />
      : <FolderOutlined style={{ ...ICON_STYLE, color: '#c09553' }} />
  }

  const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() ?? '' : ''
  if (MD_EXTS.has(ext)) return <FileMarkdownOutlined style={{ ...ICON_STYLE, color: '#519aba' }} />
  if (IMAGE_EXTS.has(ext)) return <FileImageOutlined style={{ ...ICON_STYLE, color: '#a074c4' }} />
  if (ext === 'pdf') return <FilePdfOutlined style={{ ...ICON_STYLE, color: '#e06c75' }} />
  if (WORD_EXTS.has(ext)) return <FileWordOutlined style={{ ...ICON_STYLE, color: '#4b8bf5' }} />
  if (EXCEL_EXTS.has(ext)) return <FileExcelOutlined style={{ ...ICON_STYLE, color: '#4caf50' }} />
  if (PPT_EXTS.has(ext)) return <FilePptOutlined style={{ ...ICON_STYLE, color: '#e67e22' }} />
  if (ARCHIVE_EXTS.has(ext)) return <FileZipOutlined style={{ ...ICON_STYLE, color: '#d19a66' }} />
  if (CODE_EXTS.has(ext)) return <CodeOutlined style={{ ...ICON_STYLE, color: '#61afef' }} />
  if (TEXT_EXTS.has(ext)) return <FileTextOutlined style={{ ...ICON_STYLE, color: '#abb2bf' }} />
  return <FileOutlined style={{ ...ICON_STYLE, color: '#abb2bf' }} />
}
