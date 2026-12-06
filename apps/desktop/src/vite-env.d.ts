/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
/// <reference types="vite/client" />

declare global {
  interface ImportMetaEnv {
    readonly VITE_OPENAI_API_URL?: string
    readonly VITE_ANTHROPIC_API_URL?: string
    readonly VITE_GOOGLE_API_URL?: string
    readonly VITE_GITHUB_API_URL?: string
    readonly VITE_MODEL_REGISTRY_URL?: string
    readonly VITE_MODEL_UPDATE_URL?: string
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

declare module '*.wasm?url' {
  const content: string;
  export default content;
}

declare module '*.wasm' {
  const content: string;
  export default content;
}

export interface FileSystemItem {
  name: string
  path: string
  isDirectory: boolean
  isFile: boolean
  size?: number
  lastModified?: number
}

export interface TerminalAPI {
  spawn: (options: {
    id: string
    shell?: string
    cwd?: string
    cols?: number
    rows?: number
    env?: { [key: string]: string }
    title?: string
    processType?: 'shell' | 'task' | 'debug'
    metadata?: any
  }) => Promise<{ success: boolean; pid?: number; error?: string }>
  write: (options: { id: string; data: string }) => Promise<{ success: boolean; error?: string }>
  writeOutput: (options: { id: string; data: string }) => Promise<{ success: boolean; error?: string }>
  resize: (options: { id: string; cols: number; rows: number }) => Promise<{ success: boolean; error?: string }>
  kill: (id: string, signal?: string) => Promise<{ success: boolean; error?: string }>
  sendSignal: (id: string, signal: string) => Promise<{ success: boolean; error?: string }>
  getInfo: (id: string) => Promise<{ success: boolean; info?: any; error?: string }>
  getAll: () => Promise<{ success: boolean; terminals?: any[]; error?: string }>
  fork: (sourceId: string, newId: string) => Promise<{ success: boolean; error?: string }>
  sendSequence: (id: string, sequence: string) => Promise<{ success: boolean; error?: string }>
  clearHistory: (id: string) => Promise<{ success: boolean; error?: string }>
  saveState: (id: string) => Promise<{ success: boolean; state?: any; error?: string }>
  restoreState: (state: any) => Promise<{ success: boolean; id?: string; error?: string }>
  broadcast: (data: string, filter?: string) => Promise<{ success: boolean; count?: number; error?: string }>
  getCommandHistory: (terminalId: string) => Promise<{ success: boolean; history?: any[]; error?: string }>
  getCurrentCommand: (terminalId: string) => Promise<{ success: boolean; command?: any; error?: string }>
  getDefaultShell: () => Promise<{ success: boolean; shell: string; error?: string }>
  onData: (callback: (data: { id: string; data: string; type: string }) => void) => void
  onExit: (callback: (data: { id: string; exitCode: number; signal?: number; title: string }) => void) => void
  onSpawned: (callback: (data: { id: string; pid: number; title: string; cwd: string; shell: string }) => void) => void
  onRestored: (callback: (data: { id: string; pid: number; title: string }) => void) => void
  onCommandFinished: (callback: (data: { terminalId: string; command: any }) => void) => void
  onDecorationsAvailable: (callback: (data: { terminalId: string; commandId: string; decorations: any[] }) => void) => void
  removeListeners: () => void
}

export interface RuntimeAPI {
  startLSP: (sessionId: string, languageId: string, workspacePath: string, options?: any) => Promise<{ success: boolean; sessionId?: string; error?: string; actionableHint?: string }>
  stopLSP: (sessionId: string) => Promise<{ success: boolean; error?: string }>
  sendLSPRequest: (sessionId: string, method: string, params: any) => Promise<{ success: boolean; result?: any; error?: string }>
  sendLSPNotification: (sessionId: string, method: string, params?: any) => Promise<{ success: boolean; error?: string }>
  getLanguageServers: () => Promise<{ success: boolean; servers?: any[]; error?: string }>
  startDebug: (sessionId: string, languageId: string, program: string, options?: any) => Promise<{ success: boolean; port?: number; error?: string }>
  stopDebug: (sessionId: string) => Promise<{ success: boolean; error?: string }>
  sendDebugRequest: (sessionId: string, method: string, params: any) => Promise<{ success: boolean; result?: any; error?: string }>
  getDebugSessions: () => Promise<{ success: boolean; sessions?: any[]; error?: string }>
  check: (runtimeId: string, version?: string) => Promise<{ success: boolean; installed?: boolean; isInstalled?: boolean; version?: string; managedByKalynt?: boolean; error?: string }>
  downloadAndInstall: (runtimeId: string, version?: string, options?: any) => Promise<{ success: boolean; error?: string }>
  uninstall: (runtimeId: string, version?: string) => Promise<{ success: boolean; error?: string }>
  onDownloadProgress: (callback: (data: { runtimeId: string; version?: string; bytesDownloaded?: number; totalBytes?: number; progress?: number; speed: number }) => void) => () => void
  onStatus: (callback: (data: { runtimeId: string; version?: string; status: 'downloading' | 'installing' | 'completed' | 'failed'; message?: string; error?: string }) => void) => () => void
  onLog: (callback: (data: { runtimeId: string; version?: string; level: string; message: string }) => void) => () => void
  onLanguageServerStarted: (callback: (data: { sessionId: string; languageId: string; capabilities: any }) => void) => void
  onLanguageServerStopped: (callback: (data: { sessionId: string; exitCode: number }) => void) => void
  onLanguageServerError?: (callback: (data: { sessionId: string; languageId?: string; error: string; actionableHint?: string }) => void) => () => void
  onLSPNotification: (callback: (data: { sessionId: string; languageId?: string; method: string; params: any }) => void) => () => void
  onDebugSessionStarted: (callback: (data: { sessionId: string; languageId: string; port: number; configuration: any }) => void) => void
  onDebugSessionStopped: (callback: (data: { sessionId: string; exitCode: number }) => void) => void
  onDebugSessionError: (callback: (data: { sessionId: string; error: string }) => void) => void
  removeListeners: () => void
}

export interface TasksAPI {
  detectTasks: (workspacePath: string) => Promise<{ success: boolean; tasks?: any[]; error?: string }>
  executeTask: (taskId: string, task: any) => Promise<{ success: boolean; executionId?: string; error?: string }>
  killTask: (executionId: string) => Promise<{ success: boolean; error?: string }>
  getExecutions: () => Promise<{ success: boolean; executions?: any[]; error?: string }>
  getExecution: (executionId: string) => Promise<{ success: boolean; execution?: any; error?: string }>
  onTaskOutput: (callback: (data: { executionId: string; type: 'stdout' | 'stderr'; data: string }) => void) => void
  onTaskCompleted: (callback: (data: { executionId: string; exitCode: number; status: string; duration: number }) => void) => void
  onTaskError: (callback: (data: { executionId: string; error: string }) => void) => void
  onTaskCancelled: (callback: (data: { executionId: string }) => void) => void
  removeListeners: () => void
}

export interface SessionsAPI {
  createSession: (options: any) => Promise<{ success: boolean; session?: any; error?: string }>
  getSession: (sessionId: string) => Promise<{ success: boolean; session?: any; error?: string }>
  updateSession: (sessionId: string, updates: any) => Promise<{ success: boolean; error?: string }>
  deleteSession: (sessionId: string) => Promise<{ success: boolean; error?: string }>
  getAllSessions: () => Promise<{ success: boolean; sessions?: any[]; error?: string }>
  getActiveSessions: () => Promise<{ success: boolean; sessions?: any[]; error?: string }>
  saveSession: (sessionId: string) => Promise<{ success: boolean; error?: string }>
  loadSession: (sessionId: string) => Promise<{ success: boolean; session?: any; error?: string }>
  exportSession: (sessionId: string, exportPath: string) => Promise<{ success: boolean; error?: string }>
  importSession: (importPath: string) => Promise<{ success: boolean; sessionId?: string; error?: string }>
  getStats: () => Promise<{ success: boolean; stats?: any; error?: string }>
  clearOldSessions: (maxAgeHours?: number) => Promise<{ success: boolean; count?: number; error?: string }>
  onSessionCreated: (callback: (data: { session: any }) => void) => void
  onSessionUpdated: (callback: (data: { sessionId: string; updates: any }) => void) => void
  onSessionDeleted: (callback: (data: { sessionId: string }) => void) => void
  removeListeners: () => void
}

export interface UpdateAPI {
  configureToken: (token: string) => Promise<{ success: boolean; message?: string; error?: string }>
  checkForUpdates: () => Promise<{
    success: boolean
    updateAvailable?: boolean
    updateInfo?: {
      version: string
      releaseNotes?: string
      releaseDate: string
      releaseName?: string
    }
    currentVersion?: string
    error?: string
  }>
  downloadUpdate: () => Promise<{ success: boolean; error?: string }>
  installUpdate: () => Promise<{ success: boolean; error?: string }>
  getVersion: () => Promise<{ success: boolean; version?: string; error?: string }>
  getStatus: () => Promise<{ success: boolean; checking?: boolean; downloading?: boolean; error?: string }>
  onUpdateChecking: (callback: () => void) => void
  onUpdateAvailable: (callback: (info: {
    version: string
    releaseNotes?: string
    releaseDate: string
    releaseName?: string
  }) => void) => void
  onUpdateNotAvailable: (callback: (info: { version: string }) => void) => void
  onDownloadProgress: (callback: (progress: {
    bytesPerSecond: number
    percent: number
    transferred: number
    total: number
  }) => void) => void
  onUpdateDownloaded: (callback: (info: {
    version: string
    releaseNotes?: string
    releaseDate: string
    releaseName?: string
  }) => void) => void
  onUpdateError: (callback: (error: { message: string; stack?: string }) => void) => void
  removeListeners: () => void
}

export interface ElectronAPI {
  editorState: {
    load: (spaceId: string, folder: string) => Promise<import('./services/editorRecovery').EditorRecoveryState | null>
    save: (state: import('./services/editorRecovery').EditorRecoveryState) => Promise<{ success: boolean; error?: string }>
    flush: (state: import('./services/editorRecovery').EditorRecoveryState) => { success: boolean; error?: string }
  }
  platform: string
  getAppPath: () => Promise<string>
  getVersion: () => Promise<string>
  getModelsDirectory: () => Promise<string>
  getHardwareInfo: () => Promise<any>
  getPerformanceInferenceConfig: () => Promise<{ flashAttention: boolean; batchSize: number; threads: number; useSpeculativeDecoding: boolean }>
  getRealTimeStats: () => Promise<any>
  fileExists: (path: string) => Promise<boolean>
  deleteModel: (path: string) => Promise<{ success: boolean; error?: string }>
  downloadModel: (options: any) => Promise<any>
  cancelDownload: (modelId: string) => Promise<{ success: boolean; error?: string }>
  pauseDownload: (modelId: string) => Promise<any>
  resumeDownload: (modelId: string) => Promise<any>
  listPartialDownloads?: () => Promise<Array<{ filename: string; bytesDownloaded: number; path: string }>>
  rustCoreStatus?: () => Promise<{ available: boolean; binaryPath: string | null; running: boolean; version?: string }>
  onDownloadProgress: (callback: (progress: {
    modelId: string
    bytesDownloaded: number
    totalBytes: number
    speed: number
  }) => void) => () => void
  loadModel: (options: any) => Promise<any>
  unloadModel: () => Promise<any>
  generateCompletion: (options: any) => Promise<any>
  generateCompletionStream: (options: any, onToken: (token: string) => void, onComplete: (error?: string) => void) => string
  cancelGeneration: (requestId: string) => Promise<any>
  loadDraftModel: (options: { modelId: string; path: string }) => Promise<{ success: boolean; error?: string }>
  unloadDraftModel: () => Promise<{ success: boolean; error?: string }>
  getDraftModelStatus: () => Promise<{ success: boolean; loaded: boolean; modelId: string | null }>
  getModelStatus: () => Promise<{ success: boolean; loaded: boolean; modelId: string | null; generating?: boolean }>
  onLLMEvent: (callback: (event: { type: 'llm:loaded' | 'llm:unloaded'; modelId?: string; reason?: 'low-memory' | 'idle'; contextSize?: number; estimatedRamMB?: number; contextCapped?: boolean }) => void) => () => void

  terminal: TerminalAPI
  runtime: RuntimeAPI
  tasks: TasksAPI
  sessions: SessionsAPI
  update: UpdateAPI

  fs: any
  code: {
    execute: (options: any) => Promise<any>
    kill: (id: string) => Promise<{ success: boolean; error?: string }>
    writeInput: (id: string, data: string) => Promise<{ success: boolean; error?: string }>
    runCommand: (cwd: string, command: string, id?: string) => Promise<any>
    onOutput: (callback: (data: any) => void) => () => void
    onExit: (callback: (data: any) => void) => () => void
    removeListeners: () => void
    clearBinaryCache: () => Promise<{ success: boolean; error?: string }>
    clearCache: () => Promise<{ success: boolean; error?: string }>
  }
  git: any
  shell: {
    openExternal: (url: string) => Promise<{ success: boolean; error?: string } | void>
    showItemInFolder: (path: string) => Promise<{ success: boolean; error?: string } | void>
  }
  minimizeWindow: () => Promise<void>
  maximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  isMaximized: () => Promise<boolean>
  onMaximizedChange: (callback: (maximized: boolean) => void) => () => void
  window: {
    minimize: () => Promise<void>
    maximize: () => Promise<void>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
    onMaximizedChange: (callback: (maximized: boolean) => void) => () => void
    isFullScreen?: () => Promise<boolean>
    onFullScreenChange?: (callback: (fullscreen: boolean) => void) => () => void
  }
  nukeProcesses: (level: any) => Promise<{ success: boolean; message?: string; error?: string; status?: 'complete' | 'partial' | 'failed'; errors?: string[] }>
  build: any
  debug: any
  nativeVault?: {
    room(method: import('../shared/mls').RoomMethod, params: import('../shared/mls').RoomParams): Promise<import('../shared/mls').RoomReply>
    trustRoots(): Promise<string[]>
    identity(): Promise<{ peerId: string; publicKey: string }>
    peerId(publicKey: string): Promise<string>
    sign(context: string, data: string): Promise<string>
    verify(context: string, data: string, signature: string, publicKey: string): Promise<boolean>
    status(): Promise<{ exists: boolean; unlocked: boolean; wrapMode?: 'os-keychain' | 'passphrase' }>
    passphrase(value: string, action: 'set' | 'unlock'): Promise<{ success: boolean; error?: string }>
    lock(): Promise<boolean>
    encryptRoom(scope: string, update: Uint8Array): Promise<string>
    decryptRoom(scope: string, ciphertext: string): Promise<Uint8Array>
    encryptSnapshot(scope: string, data: string): Promise<string>
    decryptSnapshot(scope: string, data: string): Promise<string>
  }
  safeStorage: {
    isAvailable: () => Promise<boolean>
    getBackendStatus?: () => Promise<{ available: boolean; backend: string; isBasicText: boolean; secure: boolean }>
    set: (options: { key: string; value: string }) => Promise<{ success: boolean; encrypted?: boolean; error?: string }>
    get: (key: string) => Promise<{ success: boolean; value?: any; encrypted?: boolean; hasKey?: boolean; error?: string }>
    hasKey: (key: string) => Promise<{ success: boolean; hasKey: boolean; error?: string }>
    delete: (key: string) => Promise<{ success: boolean; error?: string }>
    listKeys: () => Promise<{ success: boolean; keys?: string[]; error?: string }>
  }
  runtimeMgmt: any
  performance: {
    setMode: (mode: 'balanced' | 'high_performance' | 'power_saver') => Promise<{ success: boolean; mode?: 'balanced' | 'high_performance' | 'power_saver'; error?: string }>
    getStatus: () => Promise<{ memory: { mode: 'balanced' | 'high_performance' | 'power_saver'; rss: number; totalPrivateBytes: number }; platform: string; arch: string }>
    requestGc: () => Promise<{ success: boolean }>
    scanWorkspace: (dirPath?: string) => Promise<string[]>
    prewarmCache: (dirPath?: string) => Promise<{ success: boolean; error?: string }>
    testDiskSpeed: () => Promise<{ read: number; write: number }>
    getBootTime: () => Promise<number>
    getInferenceConfig: () => Promise<{ flashAttention: boolean; batchSize: number; threads: number; useSpeculativeDecoding: boolean }>
    onRequestGc: (callback: () => void) => () => void
    onSuspendBackgroundTasks: (callback: () => void) => () => void
    onOptimizeMonaco: (callback: (options: Record<string, unknown>) => void) => () => void
    onDisposeWorkers: (callback: () => void) => () => void
  }
  deps: {
    detect: (workspacePath: string) => Promise<{ success: boolean; manager?: any; error?: string }>
    getForLanguage: (languageId: string) => Promise<{ success: boolean; manager?: any; error?: string }>
    install: (packageName: string, options: { workspacePath: string; global?: boolean; dev?: boolean; version?: string }) => Promise<{ success: boolean; output?: string; error?: string }>
    installAll: (workspacePath: string) => Promise<{ success: boolean; output?: string; error?: string }>
    uninstall: (packageName: string, workspacePath: string) => Promise<{ success: boolean; error?: string }>
    update: (packageName: string | null, workspacePath: string) => Promise<{ success: boolean; error?: string }>
    list: (workspacePath: string) => Promise<{ success: boolean; packages?: any[]; error?: string }>
    init: (managerName: string, workspacePath: string) => Promise<{ success: boolean; error?: string }>
    getSupportedManagers: () => Promise<any[]>
    kill: (operationId: string) => Promise<boolean>
    onOutput: (callback: (data: { operationId: string; type: string; data: string }) => void) => void
    onComplete: (callback: (data: { operationId: string; success: boolean; exitCode?: number; error?: string }) => void) => void
    removeListeners: () => void
  }
  initDB?: (dbPath: string) => Promise<void>
  dbQuery?: (sql: string, params: unknown[]) => Promise<unknown[]>
  dbRun?: (sql: string, params: unknown[]) => Promise<void>
  consumePendingDeepLinks?: () => Promise<string[]>
  on: (channel: string, callback: (...args: any[]) => void) => (() => void)

  // Extension System APIs
  extensions: {
    scan: () => Promise<any[]>
    activate: (id: string) => Promise<any>
    deactivate: (id: string) => Promise<void>
    install: (vsixPath: string) => Promise<any>
    uninstall: (id: string) => Promise<void>
    list: () => Promise<any[]>
    active: () => Promise<any[]>
    contributions: () => Promise<any>
    executeCommand: (command: string, ...args: unknown[]) => Promise<unknown>
    loadTheme: (extensionId: string, themeId: string) => Promise<any>
    startHost: () => Promise<void>
    stopHost: () => Promise<void>
    download: (url: string, targetPath: string) => Promise<void>
    onActivated: (callback: (data: { id: string }) => void) => () => void
    onDeactivated: (callback: (data: { id: string }) => void) => () => void
    onExtensionActivated: (callback: (data: { id: string }) => void) => () => void
    onExtensionDeactivated: (callback: (data: { id: string }) => void) => () => void
    onContributionsChanged: (callback: () => void) => () => void
    onShowMessage: (callback: (data: { type: string; message: string }) => void) => () => void
    removeListeners: () => void
  }

  // Dialog APIs
  dialog: {
    showOpenDialog: (options: any) => Promise<any>
  }

  // App APIs
  app: {
    getPath: (name: string) => Promise<string>
  }

  // Cloud AI requests (main process) and the agent's tools
  ai: {
    chat: (requestId: string, request: import('./types/aiProtocol').ChatRequest) => Promise<
      | { ok: true; result: import('./types/aiProtocol').ChatResult }
      | { ok: false; error: string; status?: number; aborted?: boolean; incomplete?: boolean; stopReason?: 'truncated'; partial?: import('./types/aiProtocol').ChatResult }>
    cancel: (requestId: string) => Promise<{ ok: boolean }>
    models: (provider: string, refresh?: boolean) => Promise<{
      models: import('./types/aiProtocol').ModelInfo[]
      live: boolean
      source?: 'live' | 'fallback' | 'error'
      fallback?: boolean
      status?: number
      rawCount?: number
      error?: string
    }>
    importKey?: (provider: string) => Promise<{ ok: boolean; canceled?: boolean; error?: string }>
    verify: (provider: string, key: string) => Promise<{ ok: boolean; error?: string; status?: number }>
    keyStatus: () => Promise<Partial<Record<import('./types/aiProtocol').ProviderId, boolean>>>
    localServerStatus: () => Promise<import('./types/aiProtocol').LocalServerStatus>
    connectLocalServer: (input: import('./types/aiProtocol').LocalServerInput) => Promise<{ ok: boolean; models?: import('./types/aiProtocol').ModelInfo[]; error?: string; status?: number }>
    disconnectLocalServer: () => Promise<{ ok: boolean; error?: string }>
    onEvent: (callback: (data: import('./types/aiProtocol').AiEventEnvelope) => void) => () => void
  }
  agent: {
    flushSession: (session: unknown) => { ok: boolean; error?: string }
    exec: (options: { id: string; command: string; cwd?: string; timeoutMs?: number; background?: boolean }) => Promise<{ ok: boolean; output: string; exitCode: number | null; running: boolean; timedOut?: boolean; durationMs: number; error?: string }>
    execRead: (id: string) => Promise<{ ok: boolean; output: string; running: boolean; exitCode: number | null; error?: string }>
    execKill: (id: string) => Promise<{ ok: boolean }>
    onExecOutput: (callback: (data: { id: string; data: string }) => void) => () => void
    glob: (options: { pattern: string; path?: string; limit?: number }) => Promise<{ ok: boolean; files?: string[]; total?: number; truncated?: boolean; error?: string }>
    grep: (options: { pattern: string; path?: string; glob?: string; caseSensitive?: boolean; context?: number; maxResults?: number; filesOnly?: boolean }) => Promise<{ ok: boolean; matches?: Array<{ file: string; line: number; text: string; before?: string[]; after?: string[] }>; files?: string[]; truncated?: boolean; error?: string }>
    webSearch: (options: { query: string; count?: number }) => Promise<{ ok: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string }>
    webFetch: (options: { url: string; maxChars?: number; allowPrivate?: boolean }) => Promise<{ ok: boolean; url?: string; title?: string; content?: string; contentType?: string; truncated?: boolean; error?: string }>
    listSessions: (spaceId?: string) => Promise<Array<{ id: string; title: string; spaceId?: string; provider?: string; model?: string; updatedAt: number; createdAt: number }>>
    loadSession: (id: string) => Promise<unknown>
    saveSession: (session: unknown) => Promise<{ ok: boolean; error?: string }>
    deleteSession: (id: string) => Promise<{ ok: boolean; error?: string }>
    runDiagnosticsCheck?: (options: { kind: 'python' | 'node' | 'tsc' | 'cargo' | 'go' | 'rustc'; file?: string; cwd?: string }) => Promise<{ ok: boolean; output: string; exitCode: number | null; error?: string }>
  }
  mcp?: {
    listServers: () => Promise<Array<{ id: string; name: string; transport: 'stdio' | 'http'; enabled: boolean; connected: boolean; toolCount: number; error?: string; source?: string }>>
    refresh: () => Promise<{ ok: boolean; servers: Array<{ id: string; name: string; transport: 'stdio' | 'http'; enabled: boolean; connected: boolean; toolCount: number; error?: string; source?: string }> }>
    listTools: () => Promise<Array<{ serverId: string; name: string; qualifiedName: string; description: string; inputSchema: Record<string, unknown> }>>
    callTool: (options: { serverId: string; toolName: string; arguments: Record<string, unknown> }) => Promise<{ ok: boolean; content: string; isError?: boolean; error?: string }>
    toggleServer: (serverId: string, enabled: boolean) => Promise<{ ok: boolean; error?: string }>
    onStatusChange: (callback: (servers: unknown[]) => void) => () => void
  }
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
  var electronAPI: ElectronAPI
}
