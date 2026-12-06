import Foundation
import Dispatch
#if os(macOS)
import CoreServices
import Metal
#endif

// MARK: - JSON-RPC Types

struct JSONRPCRequest: Codable {
    let jsonrpc: String
    let id: Int?
    let method: String
    let params: [String: AnyCodable]?
}

struct JSONRPCNotification: Codable {
    var jsonrpc: String = "2.0"
    let method: String
    let params: [String: AnyCodable]?
}

struct JSONRPCResponse: Codable {
    var jsonrpc: String = "2.0"
    let id: Int
    let result: [String: AnyCodable]?
    let error: JSONRPCError?
}

struct JSONRPCError: Codable {
    let code: Int
    let message: String
}

// Helper for dynamic JSON
struct AnyCodable: Codable {
    let value: Any

    init(_ value: Any) {
        self.value = value
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { value = NSNull() }
        else if let x = try? container.decode(Bool.self) { value = x }
        else if let x = try? container.decode(Int.self) { value = x }
        else if let x = try? container.decode(Double.self) { value = x }
        else if let x = try? container.decode(String.self) { value = x }
        else if let x = try? container.decode([String: AnyCodable].self) { value = x.mapValues { $0.value } }
        else if let x = try? container.decode([AnyCodable].self) { value = x.map { $0.value } }
        else { throw DecodingError.typeMismatch(AnyCodable.self, DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Unsupported type")) }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        if value is NSNull { try container.encodeNil() }
        else if let x = value as? Bool { try container.encode(x) }
        else if let x = value as? Int { try container.encode(x) }
        else if let x = value as? Double { try container.encode(x) }
        else if let x = value as? String { try container.encode(x) }
        else if let x = value as? [String: Any] { try container.encode(x.mapValues { AnyCodable($0) }) }
        else if let x = value as? [Any] { try container.encode(x.map { AnyCodable($0) }) }
    }
}

// MARK: - File Watcher (FSEvents)

class FileWatcher {
    private var stream: FSEventStreamRef?
    private let callback: (String, UInt32) -> Void
    private let path: String

    init(path: String, callback: @escaping (String, UInt32) -> Void) {
        self.path = URL(fileURLWithPath: path).resolvingSymlinksInPath().path
        self.callback = callback
    }

    deinit {
        stop()
    }

    func start(queue: DispatchQueue) {
        stop()

        let paths = [path] as CFArray
        var context = FSEventStreamContext(version: 0, info: UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque()), retain: nil, release: nil, copyDescription: nil)

        let streamCallback: FSEventStreamCallback = { (_, contextInfo, numEvents, eventPaths, eventFlags, _) in
            guard let contextInfo = contextInfo else { return }
            let watcher = Unmanaged<FileWatcher>.fromOpaque(contextInfo).takeUnretainedValue()
            guard let paths = Unmanaged<CFArray>.fromOpaque(eventPaths).takeUnretainedValue() as? [String] else {
                return
            }

            // RAM: Wrap callback dispatch in autoreleasepool to prevent ARC object accumulation
            autoreleasepool {
                let count = min(numEvents, paths.count)
                for i in 0..<count {
                    watcher.callback(paths[i], eventFlags[i])
                }
            }
        }

        stream = FSEventStreamCreate(
            nil,
            streamCallback,
            &context,
            paths,
            FSEventStreamEventId(kFSEventStreamEventIdSinceNow),
            0.3, // RAM: Increased from 0.1s to 0.3s — reduces callback frequency & ARC pressure
            UInt32(kFSEventStreamCreateFlagUseCFTypes | kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer)
        )

        guard let activeStream = stream else { return }
        FSEventStreamSetDispatchQueue(activeStream, queue)
        FSEventStreamStart(activeStream)
    }

    func stop() {
        if let s = stream {
            FSEventStreamStop(s)
            FSEventStreamInvalidate(s)
            FSEventStreamRelease(s)
            stream = nil
        }
    }
}

// MARK: - CoreML Inference Engine

enum InferenceError: LocalizedError {
    case unsupported(String)

    var errorDescription: String? {
        switch self {
        case .unsupported(let message): return message
        }
    }
}

class InferenceEngine {
    private var model: Any?

    func loadModel(path: String) throws -> Bool {
        _ = path
        throw InferenceError.unsupported("CoreML inference is not supported in this build. Please use a GGUF model with the built-in llama.cpp engine.")
    }

    func generate(prompt: String, maxTokens: Int) throws -> String {
        _ = prompt
        _ = maxTokens
        throw InferenceError.unsupported("CoreML inference is not supported in this build. Please use a GGUF model with the built-in llama.cpp engine.")
    }

    /// RAM: Release the CoreML model to free memory when idle
    func unloadModel() {
        model = nil
    }
}

// MARK: - Helper Core

class KalyntHelper {
    private let workQueue = DispatchQueue(label: "com.kalynt.helper.serial")
    private var watchers: [String: FileWatcher] = [:]
    private var inferenceEngine: InferenceEngine?
    private var buffer = Data()

    // RAM: Cache hardware stats to avoid spawning system_profiler repeatedly
    private var cachedHardwareStats: [String: Any]?
    private var hardwareStatsCacheTime: Date = .distantPast
    private let hardwareStatsCacheTTL: TimeInterval = 30.0 // 30-second cache

    // RAM: Memory pressure monitoring (macOS-specific)
    private var memoryPressureSource: DispatchSourceMemoryPressure?

    func start() {
        // RAM: Set up macOS memory pressure handler
        setupMemoryPressureMonitoring()

        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                self?.workQueue.async {
                    for watcher in self?.watchers.values ?? Dictionary<String, FileWatcher>().values {
                        watcher.stop()
                    }
                    self?.watchers.removeAll()
                    exit(0)
                }
                return
            }
            self?.workQueue.async {
                guard let self = self else { return }
                self.buffer.append(data)
                self.processBuffer()
            }
        }

        RunLoop.current.run()
    }

    /// RAM: Monitor system memory pressure and release caches when under pressure
    private func setupMemoryPressureMonitoring() {
        memoryPressureSource = DispatchSource.makeMemoryPressureSource(
            eventMask: [.warning, .critical],
            queue: workQueue
        )
        memoryPressureSource?.setEventHandler { [weak self] in
            guard let self = self else { return }
            let event = self.memoryPressureSource?.data ?? []

            if event.contains(.critical) {
                // Critical: Release everything non-essential
                self.releaseAllCaches()
                self.inferenceEngine?.unloadModel()
                self.inferenceEngine = nil
            } else if event.contains(.warning) {
                // Warning: Release caches only
                self.releaseAllCaches()
            }
        }
        memoryPressureSource?.resume()
    }

    /// RAM: Release all cached data and compact buffers
    private func releaseAllCaches() {
        cachedHardwareStats = nil
        hardwareStatsCacheTime = .distantPast

        // Compact the Data buffer to release over-allocated capacity
        if buffer.isEmpty {
            buffer = Data()
        } else {
            buffer = Data(buffer) // Reallocates to exact size
        }
    }

    private func processBuffer() {
        // RAM: Wrap processing in autoreleasepool to release intermediate objects immediately
        autoreleasepool {
            while let newlineIndex = buffer.firstIndex(of: UInt8(ascii: "\n")) {
                let lineData = buffer.prefix(upTo: newlineIndex)
                buffer.removeSubrange(0...newlineIndex)

                guard let request = try? JSONDecoder().decode(JSONRPCRequest.self, from: lineData) else {
                    continue
                }
                handle(request: request)
            }

            // RAM: Compact buffer periodically to release over-allocated memory
            if buffer.count < 1024 {
                buffer = Data(buffer)
            }
        }
    }

    private func handle(request: JSONRPCRequest) {
        guard let id = request.id else { return }

        switch request.method {
        case "hardware-stats":
            getHardwareStats(id: id)
        case "watch-start":
            startWatching(id: id, params: request.params)
        case "watch-stop":
            stopWatching(id: id, params: request.params)
        case "llm-load":
            loadLLM(id: id, params: request.params)
        case "llm-predict":
            predictLLM(id: id, params: request.params)
        case "llm-unload":
            // RAM: Allow Electron to explicitly unload the LLM when not needed
            unloadLLM(id: id)
        case "memory-trim":
            // RAM: Allow Electron to request memory compaction
            trimMemory(id: id)
        case "ping":
            sendResult(id: id, result: ["pong": true])
        default:
            sendError(id: id, message: "Method not found")
        }
    }

    private func getHardwareStats(id: Int) {
        // RAM: Return cached stats if still fresh (avoids spawning system_profiler)
        if let cached = cachedHardwareStats,
           Date().timeIntervalSince(hardwareStatsCacheTime) < hardwareStatsCacheTTL {
            sendResult(id: id, result: cached)
            return
        }

        var stats: [String: Any] = [:]
        #if os(macOS)
        autoreleasepool {
            // Prefer native Metal device query (<1 ms, exact Apple Silicon unified memory budget)
            // instead of spawning /usr/sbin/system_profiler.
            if let device = MTLCreateSystemDefaultDevice() {
                let maxWorkingSetMB = Int(device.recommendedMaxWorkingSetSize / (1024 * 1024))
                stats["metal"] = [
                    "name": device.name,
                    "recommendedMaxWorkingSetSizeMB": maxWorkingSetMB,
                    "hasUnifiedMemory": device.hasUnifiedMemory
                ]
            } else {
                let process = Process()
                process.executableURL = URL(fileURLWithPath: "/usr/sbin/system_profiler")
                process.arguments = ["SPDisplaysDataType", "-json"]
                let pipe = Pipe()
                process.standardOutput = pipe
                do {
                    try process.run()
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        stats["gpu"] = json
                    }
                } catch {
                    // Ignore unavailable system_profiler
                }
            }
        }
        #endif

        // RAM: Cache the result
        cachedHardwareStats = stats
        hardwareStatsCacheTime = Date()

        sendResult(id: id, result: stats)
    }

    private func startWatching(id: Int, params: [String: AnyCodable]?) {
        guard let path = params?["path"]?.value as? String,
              let watcherId = params?["watcherId"]?.value as? String else {
            sendError(id: id, message: "Missing path or watcherId parameter")
            return
        }

        // Stop existing if any
        watchers[watcherId]?.stop()

        let watcher = FileWatcher(path: path) { [weak self] path, flags in
            self?.sendNotification(method: "file-changed", params: [
                "path": path,
                "flags": Int(flags),
                "watcherId": watcherId
            ])
        }

        watchers[watcherId] = watcher
        watcher.start(queue: workQueue)

        sendResult(id: id, result: ["status": "watching", "path": path, "watcherId": watcherId])
    }

    private func stopWatching(id: Int, params: [String: AnyCodable]?) {
        guard let watcherId = params?["watcherId"]?.value as? String else {
            sendError(id: id, message: "Missing watcherId parameter")
            return
        }

        if let watcher = watchers[watcherId] {
            watcher.stop()
            watchers.removeValue(forKey: watcherId)
            sendResult(id: id, result: ["status": "stopped", "watcherId": watcherId])
        } else {
            sendError(id: id, message: "Watcher not found")
        }
    }

    private func loadLLM(id: Int, params: [String: AnyCodable]?) {
        guard let path = params?["path"]?.value as? String else {
            sendError(id: id, message: "Missing path parameter")
            return
        }
        // RAM: Lazy initialization — engine only created when needed
        if inferenceEngine == nil {
            inferenceEngine = InferenceEngine()
        }
        do {
            let success = try inferenceEngine!.loadModel(path: path)
            sendResult(id: id, result: ["success": success])
        } catch {
            sendError(id: id, message: error.localizedDescription)
        }
    }

    private func predictLLM(id: Int, params: [String: AnyCodable]?) {
        guard let prompt = params?["prompt"]?.value as? String,
              let maxTokens = params?["maxTokens"]?.value as? Int else {
            sendError(id: id, message: "Missing parameters")
            return
        }
        guard let engine = inferenceEngine else {
            sendError(id: id, message: "Engine not loaded")
            return
        }
        do {
            let result = try engine.generate(prompt: prompt, maxTokens: maxTokens)
            sendResult(id: id, result: ["text": result])
        } catch {
            sendError(id: id, message: error.localizedDescription)
        }
    }

    /// RAM: Unload the LLM engine and release its memory
    private func unloadLLM(id: Int) {
        inferenceEngine?.unloadModel()
        inferenceEngine = nil
        sendResult(id: id, result: ["status": "unloaded"])
    }

    /// RAM: Compact all internal data structures and request system GC
    private func trimMemory(id: Int) {
        releaseAllCaches()

        // Request malloc to return freed pages to the OS
        #if os(macOS)
        malloc_zone_pressure_relief(nil, 0)
        #endif

        sendResult(id: id, result: ["status": "trimmed"])
    }

    private func sendResult(id: Int, result: [String: Any]) {
        let response: [String: Any] = ["jsonrpc": "2.0", "id": id, "result": result]
        send(response)
    }

    private func sendNotification(method: String, params: [String: Any]) {
        let notification: [String: Any] = ["jsonrpc": "2.0", "method": method, "params": params]
        send(notification)
    }

    private func sendError(id: Int, message: String) {
        let response: [String: Any] = ["jsonrpc": "2.0", "id": id, "error": ["code": -32603, "message": message]]
        send(response)
    }

    private func send(_ dictionary: [String: Any]) {
        // RAM: Wrap JSON serialization in autoreleasepool
        autoreleasepool {
            if let data = try? JSONSerialization.data(withJSONObject: dictionary),
               let string = String(data: data, encoding: .utf8) {
                print(string)
                fflush(stdout)
            }
        }
    }
}

let helper = KalyntHelper()
helper.start()
