/** Shared Windows durable namespace helpers re-exported from the JSONL backend. @module */
export {
  acquireLockHandleWin32,
  ensureDurableDirectoryWin32,
  publishNewFileWin32,
  releaseLockHandleWin32,
} from '@deepseek-ai/dsh-session-persistence-jsonl/win32'
