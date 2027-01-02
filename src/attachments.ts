/** DSH 用户文件附件的句柄解析与 MIME 推断：把上传的文件（含音频/视频）以 ACP resource_link 转给 OpenCode。 */
import { pathToFileURL } from 'node:url';
import type { AcpContentBlock } from './acp-client.js';

export interface DshFileHandle {
  name: string;
  path: string;
}

/** DSH `fileHandleText` 生成的稳定文本格式（见 DSH `@deepseek-ai/dsh-llm` content.ts）。 */
const FILE_HANDLE_RE = /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-f]+)\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\./g;

/** 从用户文本中提取 DSH 文件句柄（文件名 + 保存的只读路径）。 */
export function extractFileHandles(text: string): DshFileHandle[] {
  const out: DshFileHandle[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(FILE_HANDLE_RE)) {
    try {
      const name = JSON.parse(m[1]!) as string;
      const path = JSON.parse(m[4]!) as string;
      const key = path + '\u0000' + name;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, path });
    } catch { /* 忽略无法解析的句柄 */ }
  }
  return out;
}

/** 扩展名 → MIME。音频/视频覆盖 OpenCode `Mime.audioVideo` 接受的全部类型（Gemini 等支持媒体的模型可用）。 */
const MIME_BY_EXT: Record<string, string> = {
  // audio
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.aif': 'audio/aiff', '.aiff': 'audio/aiff',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.flac': 'audio/flac', '.m4a': 'audio/mp4',
  // video
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.flv': 'video/x-flv',
  '.webm': 'video/webm', '.wmv': 'video/x-ms-wmv', '.3gp': 'video/3gpp',
  // image / pdf
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  // text / code（OpenCode 对 text/plain 附件会内联文本内容）
  '.txt': 'text/plain', '.text': 'text/plain', '.log': 'text/plain', '.md': 'text/plain', '.markdown': 'text/plain',
  '.csv': 'text/plain', '.tsv': 'text/plain', '.json': 'text/plain', '.jsonl': 'text/plain',
  '.yaml': 'text/plain', '.yml': 'text/plain', '.toml': 'text/plain', '.ini': 'text/plain', '.cfg': 'text/plain',
  '.xml': 'text/plain', '.html': 'text/plain', '.htm': 'text/plain', '.css': 'text/plain',
  '.js': 'text/plain', '.mjs': 'text/plain', '.cjs': 'text/plain', '.jsx': 'text/plain',
  '.ts': 'text/plain', '.tsx': 'text/plain', '.py': 'text/plain', '.rb': 'text/plain', '.php': 'text/plain',
  '.java': 'text/plain', '.kt': 'text/plain', '.swift': 'text/plain', '.c': 'text/plain', '.h': 'text/plain',
  '.cpp': 'text/plain', '.hpp': 'text/plain', '.cc': 'text/plain', '.cs': 'text/plain', '.go': 'text/plain',
  '.rs': 'text/plain', '.sh': 'text/plain', '.bash': 'text/plain', '.zsh': 'text/plain', '.ps1': 'text/plain',
  '.bat': 'text/plain', '.cmd': 'text/plain', '.sql': 'text/plain', '.graphql': 'text/plain', '.gql': 'text/plain',
  '.vue': 'text/plain', '.svelte': 'text/plain',
  // office / archives（OpenCode 会保存副本并以路径文本告知模型）
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar', '.tar': 'application/x-tar',
};

export function mimeTypeForFilename(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** 构造 ACP `resource_link`（file: URI）——OpenCode 会读取该文件并按 mimeType 作为附件/媒体传给模型。 */
export function fileResourceLink(file: DshFileHandle): AcpContentBlock {
  return { type: 'resource_link', uri: pathToFileURL(file.path).href, name: file.name, mimeType: mimeTypeForFilename(file.name) };
}
